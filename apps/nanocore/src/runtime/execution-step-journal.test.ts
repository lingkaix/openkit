import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  allocateEntityId,
  canonicalJsonText,
  RequestIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { policyDigest, sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  buildWorkerCanonicalTerminalEventRecord,
  HostObjectInventorySchema,
} from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { FakeWorkerShim } from '../../../../packages/worker-shim/src/test-support/worker-shim-fake.js';
import { listServerAuditEvents, prepareServerAuditEvent } from '../audit-events.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { runKernelRepair } from '../llm/kernel-repair-composition.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import { validatePolicyDocument } from '../policy/statements.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  createSchedulerAdmissionEntry,
  requireSchedulerExecutionAttemptAdmissionContext,
} from '../scheduler-records.js';
import type {
  ExecutionGrant,
  ExecutionHandoff,
  ExecutionInputProof,
  ExecutionProofIntent,
  SelectedExecutionInput,
} from '../storage/control-kernel-port.js';
import type { KernelExecutionEvidence } from '../storage/control-kernel-proof-codecs.js';
import { ControlProductPreconditionError } from '../storage/control-product-writer.js';
import { controlStoreFor } from '../storage/control-store.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { readProduct } from '../storage/control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  ControlCoreIdleHarnessConsumptionInputSchema,
  ControlCoreImageResultSchema,
  ControlCoreNanoHostFinalDecisionSchema,
  ControlCoreNanoHostFinalInputSchema,
  ControlNanoHostFirstSubmissionInputSchema,
  ControlNanoHostMaterializationPreparationInputSchema,
  ControlNanoHostTerminalReleaseInputSchema,
} from '../storage/core-journal-codecs.js';
import {
  admitNanoHostFirstSubmissionInDb,
  admitNanoHostWorkerFinalInDb,
  captureSecurityCanaryAuditObservation,
  closeNanoHostFailedStartInDb,
  hasCoreWorkerFinalIntake,
  inspectAcceptedNanoHostFinalInDb,
  inspectCoreNanoHostTerminalRelease,
  type NanoHostRecoveryReleaseInput,
  nanoHostTerminalReleaseWorkspaceStep,
  observeAcceptedNanoHostFinalInDb,
  readCoreImageAcquisitionRef,
  releaseCoreNanoHostRecoveryInDb,
  releaseCoreNanoHostTerminalInDb,
  requireCoreNanoHostMaterializationPreparation,
  verifyNanoHostCleanupSubmitPlacement,
} from '../storage/core-journal-native.js';
import {
  openAdmittedWorkspaceReadDb,
  openCoreDb,
  openCoreReadDb,
  openWorkspaceDb,
  serverStoragePath,
} from '../storage/db.js';
import { ExecutionAttemptRefusal } from '../storage/execution-attempt-codecs.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { publishImmutableProductJson } from '../storage/immutable-content.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import {
  prepareNanoHostCleanupOccurrence,
  readNanoHostPhysicalCleanupReceipt,
  readNanoHostRecoveryLease,
} from '../storage/nanohost-recovery-native.js';
import {
  nanoHostWorkerFinalDecisionFingerprint,
  readRetainedNanoHostSubmission,
} from '../storage/nanohost-submitted-lease.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { prepareSecurityCanaryAuditInDb } from '../storage/security-canary-audit-native.js';
import {
  ControlStandaloneAuditInputSchema,
  SECURITY_CANARY_AUDIT_FACT,
} from '../storage/standalone-audit-codecs.js';
import { storageRequestId } from '../storage/storage-owner.js';
import type { ControlWorkerFinalStatusCommand } from '../storage/worker-control-final-status-codecs.js';
import { applyWorkspaceBackendHandoffInDb } from '../storage/workspace-backend-handoff-native.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { imageContext } from '../test-support/image-intent-context.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import { submitTestNanoHostWorkerLease } from '../test-support/nanohost-worker-lease.js';
import {
  fixtureSandboxIdentity as nanoHostBackendSessionId,
  fixtureSandboxIdentity as nanoHostSandboxId,
} from '../test-support/sandbox-identity.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createEncryptedFileVaultBackend } from '../vault/vault-encrypted-file-backend.js';
import { createVaultReference, revokeVaultReference } from '../vault/vault-references.js';
import { publishCoreJournal } from './core-journal-owner.js';
import {
  inspectCoreHarnessConsumption,
  readCoreHarnessConsumption,
  recordCoreHarnessConsumption,
  recordCoreIdleHarnessConsumptionInDb,
} from './core-journal-records.js';
import {
  acceptSchedulerExecutionObservation,
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithFence,
  createSchedulerExecutionAttempt,
  EXECUTION_ATTEMPT_BUDGET_MS,
  finalizeSchedulerExecutionAttemptInput,
  markSchedulerExecutionAttemptClosing,
  recordSchedulerExecutionGrantInDb,
  recordSchedulerExecutionOperation,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from './execution-attempt-records.js';
import {
  admitKernelInputInDb,
  admitKernelSchedulerGrantInDb,
  admitRepairCallEntryInDb,
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
  CORE_REPAIR_EXECUTION_DEFINITION,
  CORE_SCHEDULER_EXECUTION_DEFINITION,
  commitKernelExecutionEvidenceInDb,
  commitKernelInputProofInDb,
  commitRepairReservationStep,
  commitRepairTerminalAuditInDb,
  createExecutionStepJournalReader,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
  inspectKernelInputDisposition,
  inspectKernelInputProofInDb,
  inspectKernelProofReceipt,
  inspectRepairReservationStep,
  kernelSchedulerScopeIsHeld,
  readExecutionJournalEndedStep,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  readKernelSchedulerGrantInDb,
  releaseKernelExecutionScopesInDb,
  settleExecutionJournalStep,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
  writeExecutionJournalIntent,
} from './execution-journal.js';
import { ExecutionReconciler } from './execution-reconciler.js';
import type {
  ExecutionJournalAdmission,
  ExecutionJournalIntent,
  ExecutionJournalSettlement,
  ExecutionJournalSpan,
} from './execution-step-journal.js';
import { hasNanoHostAttemptPreEffectProof } from './nanohost-attempt-recovery.js';
import { createNanoHostEffectRequest } from './nanohost-effect-identity.js';
import { getNanoHostRuntimeTarget } from './nanohost-runtime-target-records.js';
import {
  markWorkerBackendWorkspaceHandoffComplete,
  readNanoHostCreatorForSession,
  recordWorkerBackendSessionMaterializing,
  transitionWorkerBackendSessionState,
} from './worker-backend-session-records.js';
import { writeWorkerControlAcceptedRecord } from './worker-control-records.js';
import { acceptWorkerControlSequence } from './worker-control-sequences.js';
import {
  prepareWorkerTurnJournalIntents,
  withPreparedWorkerSubmission,
} from './worker-governance-turn-executor.js';
import { WorkerImageSettlementConflict } from './worker-image-settlements-records.js';
import {
  buildWorkspaceInputSnapshots,
  buildWorkspaceMaterializationRecords,
} from './workspace-materializer.js';

// These contracts require the real migration and implementation tracked in legacy:docs/changes/202610201240000000-core_execution_journal/plan.md.
// Until then, typecheck only: unavailable methods or tables are blockers, not behavioral RED.
// No readiness skip or substitute journal is permitted; ordinary producer ordering/atomicity needs its own crossing.

/** Exercises every retained AnyValue kind without converting bigint or narrowing span metadata. */
function openSpan(id: number): ExecutionJournalSpan & { endTimeUnixNano: null } {
  const time = BigInt(Date.now()) * 1_000_000n + 123n;
  return {
    traceId: '1'.repeat(32),
    spanId: id.toString(16).padStart(16, '0'),
    traceState: 'vendor=journal-fixture',
    flags: 1,
    name: 'administrative image preparation',
    kind: 'INTERNAL',
    startTimeUnixNano: time,
    endTimeUnixNano: null,
    status: { code: 'UNSET' },
    attributes: [
      { key: 'empty', value: { type: 'empty' } },
      { key: 'text', value: { type: 'string', value: 'bounded diagnostic' } },
      { key: 'flag', value: { type: 'boolean', value: false } },
      { key: 'minimum', value: { type: 'int', value: -9_223_372_036_854_775_808n } },
      { key: 'maximum', value: { type: 'int', value: 9_223_372_036_854_775_807n } },
      { key: 'unsafe-number', value: { type: 'int', value: 9_007_199_254_740_993n } },
      { key: 'double-one', value: { type: 'double', value: 1.0 } },
      { key: 'binary', value: { type: 'bytes', value: [0, 128, 255] } },
      {
        key: 'nested',
        value: {
          type: 'array',
          value: [
            { type: 'int', value: 1n },
            { type: 'kvlist', value: [{ key: 'item', value: { type: 'boolean', value: true } }] },
          ],
        },
      },
    ],
    droppedAttributesCount: 2,
    events: [
      { timeUnixNano: time + 1n, name: 'first', attributes: [], droppedAttributesCount: 1 },
      { timeUnixNano: time + 2n, name: 'second', attributes: [], droppedAttributesCount: 0 },
    ],
    droppedEventsCount: 3,
    links: [
      {
        traceId: '2'.repeat(32),
        spanId: '2'.repeat(16),
        traceState: 'vendor=linked',
        flags: 1,
        attributes: [{ key: 'ordinal', value: { type: 'int', value: 2n } }],
        droppedAttributesCount: 4,
      },
      {
        traceId: '3'.repeat(32),
        spanId: '3'.repeat(16),
        flags: 0,
        attributes: [],
        droppedAttributesCount: 0,
      },
    ],
    droppedLinksCount: 5,
    instrumentationScope: {
      name: 'openkit.independent-journal-fixture',
      version: '1',
      schemaUrl: 'https://opentelemetry.io/schemas/1.36.0',
      attributes: [{ key: 'scope', value: { type: 'bytes', value: [128] } }],
      droppedAttributesCount: 6,
    },
    resource: {
      schemaUrl: 'https://opentelemetry.io/schemas/1.36.0',
      attributes: [{ key: 'service.name', value: { type: 'string', value: 'journal-fixture' } }],
      droppedAttributesCount: 7,
    },
  };
}

/** Supplies explicit primitive inputs, not actor authorization, receiver proof or an administrative producer. */
function journalFixture() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-execution-journal-'));
  let db = openCoreDb(root);
  onTestFinished(() => {
    if (db.sqlite.open) db.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyMigrations(db);
  const execution: ExecutionJournalAdmission = {
    ref: { owner: { kind: 'server' }, executionId: 'independent-image-preparation' },
    definitionVersion: 'core-image-acquire/v1',
    workId: testEntityId('tu', 'journal-primitive-work'),
    fingerprint: 'a'.repeat(64),
    exclusionRefs: ['fixture:retained-exclusion:v1'],
    span: openSpan(1),
  };
  const deadline = BigInt(Date.now() + 60_000) * 1_000_000n + 789n;
  return {
    root,
    execution,
    get db() {
      return db;
    },
    get reader() {
      return createExecutionStepJournalReader(db, { kind: 'server' });
    },
    reopen() {
      db.sqlite.close();
      db = openCoreDb(root);
    },
    intent(id = 1): ExecutionJournalIntent {
      return {
        execution,
        stepId: `step-${id}`,
        parentStepId: null,
        parent: null,
        inspectedStep: null,
        carriage: {
          operation: 'image.acquire',
          requestId: id.toString(16).padStart(64, '0'),
          sequence: null,
          bindingRef: null,
        },
        control: {
          definitionVersion: execution.definitionVersion,
          kind: 'resolve-setup',
          target: {
            backendKind: 'nanohost',
            targetId: 'fixture-selected-target',
            allocationRef: null,
          },
          workId: execution.workId,
          operationId: null,
          attemptId: null,
          invocationId: `independent-invocation-${id}`,
          actor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
          inputRefs: ['fixture:immutable-image-input:v1'],
          outputRefs: [],
          fingerprint: 'b'.repeat(64),
          permittingDecisionRef: null,
          authorityRefs: ['fixture:admitted-authority:v1'],
          retryDeclarationRef: null,
          retryPermitted: false,
          deadlineUnixNano: deadline,
          physicalFenceRefs: [],
        },
        span: { ...openSpan(id + 1), parentSpanId: execution.span.spanId },
      };
    },
  };
}

/** Selects the actual persisted revision; a prepared end is not a receipt or an effect result. */
async function ending(
  fixture: ReturnType<typeof journalFixture>,
  intent: ExecutionJournalIntent,
  state: ExecutionJournalSettlement['state'] = 'completed'
): Promise<ExecutionJournalSettlement> {
  const execution = await fixture.reader.readExecution(intent.execution.ref);
  return {
    ref: { execution: intent.execution.ref, stepId: intent.stepId },
    expectedExecutionRevision: execution.revision,
    state,
    outputRefs: ['fixture:retained-result:v1'],
    span: {
      ...intent.span,
      endTimeUnixNano: intent.span.startTimeUnixNano + 123_456_789n,
      status:
        state === 'unknown'
          ? { code: 'ERROR', description: 'Effect outcome remains unknown.' }
          : { code: 'OK' },
      attributes:
        state === 'unknown'
          ? [
              ...intent.span.attributes,
              { key: 'openkit.outcome.uncertain', value: { type: 'boolean', value: true } },
            ]
          : intent.span.attributes,
    },
    nextPhase: 'open',
    terminalCause: null,
    exclusionRefs: intent.execution.exclusionRefs,
  };
}

function toReleaseSpanId(label: string): string {
  return sha256CanonicalJson(label).slice(0, 16);
}

function addTerminalReleaseTestScope(f: ReturnType<typeof journalFixture>, grant: ExecutionGrant) {
  f.db.sqlite.transaction(() => {
    const root = readExecutionJournalRoot(f.db, grant.execution);
    const base = f.intent(55);
    const span = { ...root.span, spanId: base.span.spanId, endTimeUnixNano: null };
    const intent = writeExecutionJournalIntent(f.db, {
      ...base,
      execution: { ...root, span: { ...root.span, endTimeUnixNano: null } },
      control: {
        ...base.control,
        kind: 'observe',
        workId: root.workId,
        definitionVersion: root.definitionVersion,
      },
      span,
    });
    const current = readExecutionJournalRoot(f.db, grant.execution);
    settleExecutionJournalStep(f.db, {
      ref: intent.ref,
      expectedExecutionRevision: current.revision,
      state: 'completed',
      outputRefs: [],
      span: { ...span, endTimeUnixNano: span.startTimeUnixNano, status: { code: 'OK' } },
      nextPhase: 'closing',
      terminalCause: current.terminalCause,
      exclusionRefs: [...current.exclusionRefs, 'volume:outside-release'],
    });
  })();
}

describe('persisted execution journal contracts', () => {
  it.each(['ordinary', 'cancellation'] as const)(
    'retains %s NanoHost final intake and observes only the independently accepted final',
    async (mode) => {
      const f = journalFixture();
      const native = openNanoHostTestOwner();
      const workspaceId = testEntityId('ws', 'final-intake');
      const threadId = testEntityId('th', 'final-intake');
      const turnId = testEntityId('tu', 'final-intake');
      const launchId = testEntityId('launch', 'final-intake');
      const tokenHash = 'c'.repeat(64);
      const sandboxBindingRef = 'sandbox-final-intake';
      const packageSnapshotId = 'package-final-intake';
      const userId = ensureLocalUser(f.db);
      const triggerActor = { kind: 'user' as const, id: userId };
      recordWorkspaceOwnerMembership({ coreDb: f.db, workspaceId, ownerUserId: userId });
      const entry = createSchedulerAdmissionEntry(f.db, {
        queueEntryId: 'final-intake-queue',
        backendId: 'nanohost',
        workspaceId,
        threadId,
        turnId,
        triggerActor,
        inputRef: schedulerFixtureInput(workspaceId, turnId, 'Complete the original final.'),
        requestedAgentId: 'agent_worker',
      });
      const attempt = await submitTestNanoHostWorkerLease(
        f.db,
        entry,
        sandboxBindingRef,
        {
          launchId,
          packageSnapshotId,
          workerControlTokenHash: tokenHash,
          workerCapabilityTokenHash: 'd'.repeat(64),
          workerInferenceTokenHash: 'e'.repeat(64),
        },
        { nativePath: native.sqlite.name }
      );
      const {
        lease: { grant },
      } = readRetainedNanoHostSubmission(f.db, attempt.attemptId)!;
      const clock = (ms: number) => new Date(Date.parse(attempt.createdAt) + ms).toISOString();
      const lineage = {
        workspaceId,
        threadId,
        turnId,
        launchId,
        packageSnapshotId,
        requestId: null,
      };
      const input: ControlWorkerFinalStatusCommand = {
        lineage,
        sandboxBindingRef,
        tokenHash,
        payload: {
          terminalData:
            mode === 'ordinary'
              ? { status: 'completed', stopReason: 'end_turn', evidenceManifestDigests: {} }
              : { status: 'cancelled', stopReason: 'aborted', evidenceManifestDigests: {} },
          sequence: 3,
          acceptedAt: clock(1000),
          eventAcceptedAt: clock(1001),
        },
      };
      const decide = async (command = input) =>
        ControlCoreNanoHostFinalDecisionSchema.parse(
          f.db.sqlite
            .transaction(() =>
              native.sqlite
                .transaction(() =>
                  admitNanoHostWorkerFinalInDb(
                    f.db,
                    ControlCoreNanoHostFinalInputSchema.parse(command),
                    native.sqlite
                  )
                )
                .deferred()
            )
            .immediate()
        );
      const observe = (command = input) =>
        f.db.sqlite
          .transaction(() =>
            observeAcceptedNanoHostFinalInDb(
              f.db,
              ControlCoreNanoHostFinalInputSchema.parse(command),
              native.sqlite
            )
          )
          .immediate();
      const history = () => ({
        attempt: requireSchedulerExecutionAttempt(f.db, attempt.attemptId),
        roots: f.db.sqlite.prepare('SELECT * FROM control_executions ORDER BY id').all(),
        steps: f.db.sqlite
          .prepare('SELECT * FROM control_execution_steps ORDER BY execution_id, ordinal')
          .all(),
      });
      const cause = mode === 'ordinary' ? 'worker-final-status' : 'turn-cancelled';
      if (mode === 'cancellation') {
        markSchedulerExecutionAttemptClosing(f.db, {
          attemptId: attempt.attemptId,
          cause,
          now: () => clock(500),
        });
        const before = history();
        await expect(
          decide({
            ...input,
            payload: {
              ...input.payload,
              terminalData: {
                status: 'completed',
                stopReason: 'end_turn',
                evidenceManifestDigests: {},
              },
            },
          })
        ).rejects.toMatchObject({ code: 'worker_control_lease_not_live' });
        expect(history()).toEqual(before);
      }
      await expect(decide()).resolves.toEqual({
        kind: mode === 'ordinary' ? 'decided' : 'cancellation-decided',
        grant,
        fingerprint: nanoHostWorkerFinalDecisionFingerprint(input),
        acceptedAt: clock(1000),
        eventAcceptedAt: clock(1001),
      });
      const accepted = history();
      expect(accepted.attempt).toMatchObject({
        phase: 'closing',
        terminalCause: cause,
        disposition: 'unknown',
      });
      expect(observe()).toEqual({ state: 'unknown' });
      expect(history()).toEqual(accepted);

      const root = await f.reader.readExecution(grant.execution);
      const releaseDraft = f.intent();
      const releaseIntent: ExecutionJournalIntent = {
        ...releaseDraft,
        execution: { ...root, span: { ...root.span, endTimeUnixNano: null } },
        stepId: 'release-with-intake-only',
        control: {
          ...releaseDraft.control,
          definitionVersion: root.definitionVersion,
          kind: 'release',
          operationId: grant.operationId,
          attemptId: attempt.attemptId,
          workId: turnId,
        },
        span: { ...releaseDraft.span, traceId: root.span.traceId, parentSpanId: root.span.spanId },
      };
      const release = f.db.sqlite.transaction(() =>
        releaseKernelExecutionScopesInDb(f.db, releaseIntent, grant, root.revision, () => true)
      )();
      expect(release).toEqual({ state: 'unknown' });
      expect(kernelSchedulerScopeIsHeld(f.db, [`turn:${turnId}`])).toBe(true);
      expect(history()).toEqual(accepted);

      f.reopen();
      await native.reopen();
      const retry = {
        ...input,
        payload: { ...input.payload, acceptedAt: clock(3000), eventAcceptedAt: clock(3001) },
      };
      // Owner: refuseWorkerFinalEvidence. An intake without an applied final is not a retry.
      const unavailableFinal = {
        code: 'worker_control_final_evidence_unavailable',
        message: 'Core Worker final owner cannot verify the original final evidence.',
        status: 503,
      };
      await expect(decide(retry)).rejects.toMatchObject(unavailableFinal);
      await expect(
        decide({ ...retry, payload: { ...retry.payload, sequence: 4 } })
      ).rejects.toMatchObject({
        code: 'worker_control_sequence_conflict',
        message: 'Worker final conflicts with its retained original.',
        status: 409,
      });
      await expect(
        decide({
          ...retry,
          payload: {
            ...retry.payload,
            terminalData:
              mode === 'ordinary'
                ? { status: 'cancelled', stopReason: 'aborted', evidenceManifestDigests: {} }
                : { status: 'completed', stopReason: 'end_turn', evidenceManifestDigests: {} },
          },
        })
      ).rejects.toMatchObject({
        code: 'worker_control_sequence_conflict',
        message: 'Worker final conflicts with its retained original.',
        status: 409,
      });
      await expect(
        decide({ ...retry, sandboxBindingRef: 'different-binding' })
      ).rejects.toMatchObject({ code: 'worker_control_unauthorized' });
      await expect(decide({ ...retry, tokenHash: '9'.repeat(64) })).rejects.toMatchObject({
        code: 'worker_control_unauthorized',
      });
      const nativeGrant = native.sqlite
        .prepare('SELECT worker_route_binding_json FROM worker_backend_sessions WHERE attempt_id=?')
        .pluck()
        .get(attempt.attemptId) as string;
      const setNativeGrant = (json: string) =>
        native.setup((sqlite) =>
          sqlite
            .prepare(
              'UPDATE worker_backend_sessions SET worker_route_binding_json=? WHERE attempt_id=?'
            )
            .run(json, attempt.attemptId)
        );
      setNativeGrant(canonicalJsonText({ ...JSON.parse(nativeGrant), generation: '2' }));
      await expect(decide(retry)).rejects.toThrow(
        'NanoHost recovery has no original native lease.'
      );
      setNativeGrant(nativeGrant);
      expect(history()).toEqual(accepted);

      const { sequence, terminalData, acceptedAt, eventAcceptedAt } = input.payload;
      const event = buildWorkerCanonicalTerminalEventRecord({
        data: terminalData,
        lineage,
        sequence,
      });
      native.setup((sqlite) =>
        writeWorkerControlAcceptedRecord(
          { sqlite },
          {
            operation: 'final_status',
            lineage,
            sequence,
            recordKey: String(sequence),
            record: { ...terminalData, acceptedAt, sequence },
            acceptedAt,
          }
        )
      );
      expect(observe()).toEqual({ state: 'unknown' });
      expect(history()).toEqual(accepted);
      native.setup((sqlite) => {
        const owner = { sqlite };
        acceptWorkerControlSequence(owner, {
          lineage,
          operation: 'final_status',
          sequence,
          fingerprint: canonicalJsonText({ ...terminalData, lineage, sequence }),
        });
        acceptWorkerControlSequence(owner, {
          lineage,
          operation: 'event_append',
          sequence,
          fingerprint: canonicalJsonText(event),
        });
        writeWorkerControlAcceptedRecord(owner, {
          lineage,
          operation: 'event_append',
          sequence,
          recordKey: String(sequence),
          record: event,
          acceptedAt: eventAcceptedAt,
        });
      });
      const applied = observe();
      expect(applied).toMatchObject({ state: 'applied', receipt: { disposition: 'applied' } });
      if (applied.state !== 'applied') throw new Error('Expected Core acceptance.');
      const settled = history();
      f.reopen();
      await native.reopen();
      expect(inspectKernelProofReceipt(f.db, applied.receipt.intent, true)).toEqual({
        state: 'settled',
        receipt: applied.receipt,
      });
      expect(observe(retry)).toEqual({ state: 'inspect-original', receipt: applied.receipt });
      await expect(decide(input)).rejects.toMatchObject(unavailableFinal);
      const reader = openCoreReadDb(f.root);
      try {
        const readBack = reader.sqlite
          .transaction(() =>
            native.sqlite
              .transaction(() =>
                admitNanoHostWorkerFinalInDb(
                  reader,
                  ControlCoreNanoHostFinalInputSchema.parse(input),
                  native.sqlite,
                  'inspect'
                )
              )
              .deferred()
          )
          .deferred();
        expect(readBack).toEqual({
          kind: 'applied',
          result: {
            finalStatusDuplicate: true,
            eventDuplicate: true,
            nextFinalStatusSequence: 4,
            nextEventSequence: 4,
          },
        });
      } finally {
        reader.sqlite.close();
      }
      expect(history()).toEqual(settled);
      expect(settled.attempt).toMatchObject({
        phase: 'closing',
        terminalCause: cause,
        disposition: mode === 'ordinary' ? 'accepted' : 'unknown',
      });
      if (mode === 'cancellation') expect(settled.attempt).toEqual(accepted.attempt);
      expect(kernelSchedulerScopeIsHeld(f.db, [`turn:${turnId}`])).toBe(true);
      native.setup((sqlite) =>
        sqlite.prepare("DELETE FROM worker_control_records WHERE operation='event_append'").run()
      );
      expect(observe(retry)).toEqual({ state: 'unknown' });
      expect(history()).toEqual(settled);
    }
  );

  it('checks the original canary actor and subject against the exact live Native route', async () => {
    const f = journalFixture();
    const native = openNanoHostTestOwner();
    const workspaceId = testEntityId('ws', 'canary-audit');
    const workspace = openWorkspaceDb(f.root, workspaceId);
    onTestFinished(() => workspace.sqlite.close());
    applyScopedMigrations(workspace);
    const userId = ensureLocalUser(f.db);
    const triggerActor = { kind: 'user' as const, id: userId };
    recordWorkspaceOwnerMembership({ coreDb: f.db, workspaceId, ownerUserId: userId });
    const pkg = await recordTestAgentEnvironmentPackage(workspace, {
      suffix: 'canary_audit',
      triggerActor,
      workspaceInputIds: [],
    });
    const { threadId, turnId, launchId } = pkg.scope;
    const requestId = pkg.scope.requestId ?? null;
    const admission = createSchedulerAdmissionEntry(f.db, {
      backendId: 'nanohost',
      queueEntryId: 'canary-audit-queue',
      workspaceId,
      threadId,
      turnId,
      ...(requestId === null ? {} : { requestId }),
      triggerActor,
      requestedAgentId: pkg.agent.agentId,
      inputRef: schedulerFixtureInput(workspaceId, turnId, 'Original canary input.'),
    });
    const attempt = await submitTestNanoHostWorkerLease(
      f.db,
      admission,
      'canary-original-sandbox',
      {
        launchId,
        packageSnapshotId: pkg.snapshotId,
        workerControlTokenHash: 'a'.repeat(64),
        workerInferenceTokenHash: 'b'.repeat(64),
        workerCapabilityTokenHash: 'c'.repeat(64),
      },
      { nativePath: native.sqlite.name }
    );
    const lineage = {
      workspaceId,
      threadId,
      turnId,
      launchId,
      requestId,
      packageSnapshotId: pkg.snapshotId,
    };
    const actor = { kind: 'agent' as const, id: pkg.agent.agentId, responsibleUserId: userId };
    const event = prepareServerAuditEvent({
      ...SECURITY_CANARY_AUDIT_FACT,
      coreDb: f.db,
      workspaceId,
      threadId,
      turnId,
      launchId,
      itemId: pkg.scope.itemId ?? null,
      requestId: RequestIdSchema.safeParse(requestId).data ?? null,
      agentId: pkg.agent.agentId,
      actor,
      subject: actor,
      category: 'capability',
      outcome: 'denied',
      severity: 'warning',
    });
    const underNative = <Value>(run: () => Value) =>
      f.db.sqlite.transaction(() => native.sqlite.transaction(run).deferred()).immediate();
    const capture = (authenticatedCapabilityHash?: string) =>
      underNative(() =>
        captureSecurityCanaryAuditObservation(
          f.db,
          native.sqlite,
          lineage,
          authenticatedCapabilityHash
        )
      );
    expect(capture('c'.repeat(64))).toEqual(capture());
    expect(capture('a'.repeat(64))).toBeNull();
    const observation = capture();
    expect(observation).toMatchObject({
      attemptId: attempt.attemptId,
      sandboxBindingRef: attempt.bindingRef,
    });
    if (!observation) throw new Error('Expected the original live canary route.');
    const input = ControlStandaloneAuditInputSchema.parse({
      stage: 'security.canary',
      canaryLineage: lineage,
      canaryObservation: observation,
      event,
    });
    const decide = (candidate = input, available = true) =>
      underNative(() =>
        prepareSecurityCanaryAuditInDb(
          f.db,
          candidate,
          available
            ? (currentLineage) =>
                captureSecurityCanaryAuditObservation(f.db, native.sqlite, currentLineage)
            : undefined
        )
      );
    expect(decide()).toBe('inactive');
    expect(decide()).toBe('inactive');
    expect(() => decide(input, false)).toThrow(ControlProductPreconditionError);
    expect(() => decide({ ...input, canaryObservation: undefined })).toThrow(
      ControlProductPreconditionError
    );
    expect(() =>
      decide({ ...input, canaryLineage: { ...lineage, requestId: 'foreign-request' } })
    ).toThrow(ControlProductPreconditionError);
    for (const field of ['actor', 'subject'] as const) {
      for (const responsibleUserId of [null, testEntityId('usr', 'canary-other-user')]) {
        const changed = {
          ...input,
          event: { ...event, [field]: { ...actor, responsibleUserId } },
        };
        expect(() => decide(changed)).toThrow(ControlProductPreconditionError);
      }
    }

    const originalBindingJson = native.sqlite
      .prepare('SELECT worker_route_binding_json FROM worker_backend_sessions WHERE attempt_id = ?')
      .pluck()
      .get(attempt.attemptId) as string;
    native.setup((sqlite) =>
      sqlite
        .prepare(
          'UPDATE worker_backend_sessions SET worker_route_binding_json = ? WHERE attempt_id = ?'
        )
        .run(
          canonicalJsonText({ ...JSON.parse(originalBindingJson), capability: 'd'.repeat(64) }),
          attempt.attemptId
        )
    );
    expect(capture('c'.repeat(64))).toBeNull();
    const refreshed = capture('d'.repeat(64));
    expect(refreshed).toMatchObject({
      attemptId: observation.attemptId,
      sandboxBindingRef: observation.sandboxBindingRef,
    });
    expect(refreshed?.observationHash).not.toBe(observation.observationHash);
    expect(() => decide()).toThrow(ControlProductPreconditionError);
    expect(decide({ ...input, canaryObservation: refreshed! })).toBe('inactive');
    native.setup((sqlite) =>
      sqlite
        .prepare(
          'UPDATE nanohost_runtime_targets SET connection_generation = connection_generation + 1'
        )
        .run()
    );
    const targetChanged = capture();
    expect(targetChanged?.observationHash).not.toBe(refreshed?.observationHash);
    expect(() => decide({ ...input, canaryObservation: refreshed! })).toThrow(
      ControlProductPreconditionError
    );
    markSchedulerExecutionAttemptClosing(f.db, {
      attemptId: attempt.attemptId,
      cause: 'turn-cancelled',
    });
    expect(capture()).toBeNull();
    expect(() => decide({ ...input, canaryObservation: targetChanged! })).toThrow(
      ControlProductPreconditionError
    );
    expect(listServerAuditEvents(f.db).filter((row) => row.action === 'security.canary')).toEqual(
      []
    );
  });

  it.each([
    ['releases exact NanoHost terminal evidence for the next Workspace Turn', false, false, null],
    ['releases exact NanoHost terminal evidence for the next Workspace Turn', true, false, null],
    ['audits fenced transcript abandonment and keeps writable volume exclusion', true, true, null],
    [
      'keeps scoped abandonment held when accepted Worker final contradicts the Turn',
      true,
      true,
      { status: 'failed', stopReason: 'error', decision: 'hold' },
    ],
    [
      'keeps scoped abandonment held when accepted Worker final agrees on status only',
      true,
      true,
      { status: 'completed', stopReason: 'length', decision: 'hold' },
    ],
    [
      'audits scoped abandonment once when the accepted Worker final matches the Turn',
      true,
      true,
      { status: 'completed', stopReason: 'completed', decision: 'release' },
    ],
    [
      'keeps scoped abandonment held when the accepted Worker final has no Workspace terminal event',
      true,
      true,
      { status: 'completed', stopReason: 'completed', decision: 'hold', evidence: 'missing' },
    ],
    [
      'keeps scoped abandonment held when the accepted Worker final has conflicting Workspace terminal events',
      true,
      true,
      { status: 'completed', stopReason: 'completed', decision: 'hold', evidence: 'conflicting' },
    ],
  ] as const)('%s (outside scope=%s)', async (...testCase) => {
    const [, outsideScope, abandonTranscript, terminalCase] = testCase;
    const acceptedTurnStatus = terminalCase?.status;
    const f = journalFixture();
    const admitted = acceptedTurnStatus ? await openAdmittedTestNanoHost(f.db) : null;
    const native = admitted
      ? {
          sqlite: new Database(serverStoragePath(f.root, 'nanohost'), {
            readonly: true,
            fileMustExist: true,
          }),
          setup: async (write: (sqlite: Database.Database) => void) => {
            await mutateAdmittedTestNanoHost(f.db, write);
          },
        }
      : openNanoHostTestOwner();
    if (admitted) onTestFinished(() => native.sqlite.close());
    const store = acceptedTurnStatus ? new FsStore({ dataRoot: f.root }) : null;
    const workspaceId =
      (await store?.createWorkspace('Accepted final scoped release'))?.id ??
      testEntityId('ws', 'terminal-release');
    const workspace = openWorkspaceDb(f.root, workspaceId);
    onTestFinished(() => workspace.sqlite.close());
    applyScopedMigrations(workspace);
    const userId = ensureLocalUser(f.db);
    const actor = { kind: 'user' as const, id: userId };
    recordWorkspaceOwnerMembership({ coreDb: f.db, workspaceId, ownerUserId: userId });
    const pkg = await recordTestAgentEnvironmentPackage(workspace, {
      suffix: 'terminal_release',
      triggerActor: actor,
      workspaceInputIds: [],
    });
    const { turnId, threadId, launchId } = pkg.scope;
    if (store) {
      onTestFinished(shutdownControlStoreWorkerClient);
      await store.createThread(workspaceId, 'Original Worker final', threadId);
      await store.createTurn(workspaceId, threadId, 'Original terminal input.', actor, null, {
        turnId,
      });
    }
    const entry = createSchedulerAdmissionEntry(f.db, {
      backendId: 'nanohost',
      queueEntryId: 'terminal-release-queue',
      workspaceId,
      threadId,
      turnId,
      inputRef: schedulerFixtureInput(workspaceId, turnId, 'Original terminal input.'),
      triggerActor: actor,
      requestedAgentId: pkg.agent.agentId,
    });
    const bindingRef = 'terminal-release-binding';
    const attempt = await submitTestNanoHostWorkerLease(
      f.db,
      entry,
      bindingRef,
      {
        launchId,
        packageSnapshotId: pkg.snapshotId,
        workerControlTokenHash: 'a'.repeat(64),
        workerInferenceTokenHash: 'b'.repeat(64),
        workerCapabilityTokenHash: 'c'.repeat(64),
      },
      { nativePath: native.sqlite.name }
    );
    const {
      lease: { grant },
    } = readRetainedNanoHostSubmission(f.db, attempt.attemptId)!;
    const physicalAt = new Date(Date.parse(attempt.createdAt) + 3_000).toISOString();
    const fenceRef = `worker-backend:${attempt.attemptId}:${physicalAt}`;
    const target = getNanoHostRuntimeTarget(native, `test-target-${turnId}`)!;
    if (!abandonTranscript || acceptedTurnStatus) {
      const finalInput: ControlWorkerFinalStatusCommand = {
        lineage: {
          workspaceId,
          threadId,
          turnId,
          launchId,
          packageSnapshotId: pkg.snapshotId,
          requestId: null,
        },
        sandboxBindingRef: bindingRef,
        tokenHash: 'a'.repeat(64),
        payload: {
          sequence: 2,
          acceptedAt: new Date(Date.parse(attempt.createdAt) + 1_000).toISOString(),
          eventAcceptedAt: new Date(Date.parse(attempt.createdAt) + 1_001).toISOString(),
          terminalData: {
            status: 'completed',
            stopReason: 'end_turn',
            evidenceManifestDigests: {},
          },
        },
      };
      if (admitted) {
        const owner = admitted.value.owner;
        const first = await owner.workerControlFinalStatus(finalInput);
        expect(first).toMatchObject({ finalStatusDuplicate: false, eventDuplicate: false });
        const applied = inspectAcceptedNanoHostFinalInDb(f.db, native.sqlite, attempt.attemptId);
        expect(applied).toMatchObject({ state: 'settled', grant });
        if (terminalCase?.decision === 'release') {
          const retry = {
            ...finalInput,
            payload: { ...finalInput.payload, acceptedAt: physicalAt, eventAcceptedAt: physicalAt },
          };
          await expect(owner.workerControlFinalStatus(retry)).resolves.toEqual({
            ...first,
            finalStatusDuplicate: true,
            eventDuplicate: true,
          });
          await expect(
            owner.workerControlFinalStatus({ ...retry, payload: { ...retry.payload, sequence: 3 } })
          ).rejects.toMatchObject({
            commit: 'not-committed',
            domain: { code: 'worker_control_sequence_conflict' },
          });
          expect(inspectAcceptedNanoHostFinalInDb(f.db, native.sqlite, attempt.attemptId)).toEqual(
            applied
          );
        }
      } else {
        f.db.sqlite.transaction(() =>
          native.sqlite
            .transaction(() => admitNanoHostWorkerFinalInDb(f.db, finalInput, native.sqlite))
            .deferred()
        )();
      }
    }
    if (store && terminalCase) {
      await store.completeTurn(
        turnId,
        { status: terminalCase.status, completedAt: new Date().toISOString() },
        { stopReason: terminalCase.stopReason }
      );
      expect(store.getTurnById(turnId).status).toBe(terminalCase.status);
    }
    const [materialize, terminal, release] = prepareWorkerTurnJournalIntents(
      workspace,
      pkg,
      attempt,
      {
        backendKind: 'nanohost',
        targetId: target.targetId,
        allocationRef: bindingRef,
      }
    );
    if (!materialize || !terminal || !release)
      throw new Error('Fixture has no original Workspace intents.');
    const consumeKey = {
      harnessBindingRef: 'release-harness-binding',
      operationId: 'd'.repeat(64),
      sequence: 1,
      resultFingerprint: 'e'.repeat(64),
    };
    const workspaceIntent = (
      id: string,
      kind: ExecutionJournalIntent['control']['kind'],
      operation: string
    ) => ({
      ...materialize,
      stepId: id,
      control: { ...materialize.control, kind, invocationId: id },
      carriage: { ...materialize.carriage, operation },
      span: { ...materialize.span, spanId: toReleaseSpanId(id) },
    });
    const output = workspaceIntent('release-output', 'collect', 'worker.collect.publication');
    const evidence = workspaceIntent('release-evidence', 'collect', 'worker.collect.transcript');
    const loss = {
      ...workspaceIntent(
        'release-transcript-loss',
        'inspect-cleanup',
        'worker.collect.transcript.loss'
      ),
      inspectedStep: { execution: evidence.execution.ref, stepId: evidence.stepId },
      span: {
        ...materialize.span,
        spanId: toReleaseSpanId('release-transcript-loss'),
        links: [
          {
            traceId: evidence.span.traceId,
            spanId: evidence.span.spanId,
            flags: evidence.span.flags,
            attributes: [],
            droppedAttributesCount: 0,
          },
        ],
      },
    };
    const collection = workspaceIntent('release-capture', 'collect', 'worker.collect.capture');
    const draftConsume = workspaceIntent('release-consume', 'consume-receipt', 'turn.start');
    const consume = {
      ...draftConsume,
      control: { ...draftConsume.control, inputRefs: [consumeKey.resultFingerprint] },
      carriage: {
        operation: 'turn.start',
        bindingRef: consumeKey.harnessBindingRef,
        requestId: consumeKey.operationId,
        sequence: consumeKey.sequence,
      },
    };
    workspace.sqlite.transaction(() => {
      for (const intent of [
        materialize,
        terminal,
        release,
        output,
        evidence,
        collection,
        consume,
        ...(abandonTranscript ? [loss] : []),
      ])
        writeExecutionJournalIntent(workspace, intent);
      for (const intent of [
        materialize,
        output,
        evidence,
        ...(abandonTranscript ? [loss] : []),
        collection,
        consume,
        terminal,
        release,
      ]) {
        const root = readExecutionJournalRoot(workspace, intent.execution.ref);
        settleExecutionJournalStep(workspace, {
          ref: { execution: root.ref, stepId: intent.stepId },
          expectedExecutionRevision: root.revision,
          state: abandonTranscript && intent === evidence ? 'unknown' : 'completed',
          outputRefs:
            intent === release || intent === loss
              ? [fenceRef]
              : intent === consume
                ? [consumeKey.resultFingerprint]
                : [],
          span: {
            ...intent.span,
            endTimeUnixNano: intent.span.startTimeUnixNano,
            status: { code: abandonTranscript && intent === evidence ? 'ERROR' : 'OK' },
          },
          nextPhase: intent === release ? 'closed' : intent === terminal ? 'closing' : 'open',
          terminalCause: 'completed',
          exclusionRefs: intent === release ? [] : root.exclusionRefs,
        });
      }
    })();
    acceptSchedulerExecutionObservation(f.db, {
      ...grant,
      disposition: 'accepted',
      execution: 'terminal',
      outcomeRef: abandonTranscript ? `turn:${turnId}:${acceptedTurnStatus ?? 'failed'}` : null,
      fenceRef: abandonTranscript ? fenceRef : null,
    });
    if (abandonTranscript)
      markSchedulerExecutionAttemptClosing(f.db, {
        attemptId: attempt.attemptId,
        cause: 'restart-native-recovery',
        now: () => physicalAt,
      });
    const { lease } = readRetainedNanoHostSubmission(f.db, attempt.attemptId)!;
    native.setup((sqlite) => {
      const owner = { sqlite };
      const key = { attemptId: attempt.attemptId, now: () => physicalAt };
      const { proof } = readNanoHostRecoveryLease(sqlite, lease);
      transitionWorkerBackendSessionState(owner, {
        ...key,
        fromState: 'launching',
        toState: 'cleanup-pending',
      });
      transitionWorkerBackendSessionState(owner, {
        ...key,
        fromState: 'cleanup-pending',
        toState: 'physical-cleaned',
      });
      sqlite
        .prepare('UPDATE worker_backend_sessions SET worker_recovery_json = ? WHERE attempt_id = ?')
        .run(
          canonicalJsonText({
            ...proof,
            physicalCleanup: {
              observedAt: physicalAt,
              connectionGeneration: target.connectionGeneration,
              physicalEpoch: target.physicalEpoch,
            },
          }),
          attempt.attemptId
        );
      transitionWorkerBackendSessionState(owner, {
        ...key,
        fromState: 'physical-cleaned',
        toState: 'cleaned',
      });
    });
    if (!abandonTranscript)
      closeSchedulerExecutionAttemptWithFence(f.db, {
        correlation: schedulerExecutionCorrelation(lease.attempt),
        fenceRef,
        proof: {
          terminalHandoff: true,
          output: true,
          evidence: true,
          outsideWorkspaceCollection: true,
          integrationDrain: true,
          routesRevoked: true,
        },
      });
    if (outsideScope) addTerminalReleaseTestScope(f, grant);
    const root = readExecutionJournalRoot(f.db, grant.execution);
    const descriptor = (intent: ExecutionJournalIntent) => {
      const ref = { execution: intent.execution.ref, stepId: intent.stepId };
      return nanoHostTerminalReleaseWorkspaceStep(
        readExecutionJournalEndedStep(workspace, ref),
        readExecutionJournalInvocation(workspace, ref).carriage
      );
    };
    const input = ControlNanoHostTerminalReleaseInputSchema.parse({
      attemptId: attempt.attemptId,
      target: {
        targetId: target.targetId,
        identityId: target.identityId,
        deploymentId: target.deploymentId,
        connectionGeneration: target.connectionGeneration,
        physicalEpoch: target.physicalEpoch,
      },
      fenceRef,
      coveredScopeRefs: root.exclusionRefs.filter((ref) => !ref.startsWith('volume:')),
      workspaceExecutionId: release.execution.ref.executionId,
      workspaceSteps: {
        terminal: descriptor(terminal),
        output: descriptor(output),
        evidence: descriptor(evidence),
        collection: descriptor(collection),
        consume: descriptor(consume),
        release: descriptor(release),
      },
    });
    const decide = (command = input) =>
      f.db.sqlite
        .transaction(() =>
          releaseCoreNanoHostTerminalInDb(f.db, command, {
            workspace,
            native: native.sqlite,
            verifyDrainAndRevocation: () => true,
          })
        )
        .immediate();
    const successorTurn = testEntityId('tu', 'release-successor');
    const successor = createSchedulerAdmissionEntry(f.db, {
      backendId: 'nanohost',
      queueEntryId: 'terminal-release-next',
      workspaceId,
      threadId,
      turnId: successorTurn,
      inputRef: schedulerFixtureInput(workspaceId, successorTurn, 'Next Turn.'),
      triggerActor: actor,
      requestedAgentId: pkg.agent.agentId,
    });
    const place = () =>
      createSchedulerExecutionAttempt(f.db, { entry: successor, preparationInput: {} });
    expect(() => place()).toThrow('Execution placement has an unresolved writer.');
    if (!abandonTranscript)
      expect(() => decide()).toThrow('Original Core consume acknowledgement is unavailable.');
    f.db.sqlite.transaction(() =>
      recordCoreHarnessConsumption(
        f.db,
        consumeKey,
        canonicalJsonText({
          workspaceId,
          turnId,
          executionId: release.execution.ref.executionId,
          stepId: consume.stepId,
        }),
        physicalAt
      )
    )();
    if (abandonTranscript) {
      const owner = { kind: 'workspace' as const, workspaceId };
      if (terminalCase?.decision === 'hold') {
        const terminalEvent = store
          ?.getTurnEvents(turnId)
          .find((event) => event.event === 'turn.completed');
        expect(terminalEvent?.data).toMatchObject({
          type: 'turn-completed',
          stopReason: terminalCase.stopReason,
          turn: { status: terminalCase.status },
        });
        if ('evidence' in terminalCase) {
          if (!terminalEvent || terminalEvent.data.type !== 'turn-completed')
            throw new Error('Fixture has no original terminal event.');
          await shutdownControlStoreWorkerClient();
          if (terminalCase.evidence === 'missing') {
            expect(
              workspace.sqlite
                .prepare(
                  "DELETE FROM control_product_entries WHERE kind='event' AND turn_id=? AND sequence=?"
                )
                .run(turnId, terminalEvent.sequence).changes
            ).toBe(1);
          } else {
            // Add a second, independently readable terminal event with a contradictory reason.
            const scope = nativeProductScope(f.root, owner);
            const sequence = terminalEvent.sequence + 1;
            const content = await publishImmutableProductJson(
              scope.contentMount,
              owner,
              join(f.root, 'workspaces', workspaceId, 'runtime', 'staging'),
              writeRetainedV1({
                ...terminalEvent,
                sequence,
                data: { ...terminalEvent.data, stopReason: 'length' },
              })
            );
            workspace.sqlite
              .prepare(`INSERT INTO control_product_entries
                (kind,turn_id,sequence,id,revision,schema_version,content_json,identity_json)
                VALUES ('event',?,?,?,1,1,?,?)`)
              .run(
                turnId,
                sequence,
                `${turnId}:${sequence}`,
                JSON.stringify(content),
                JSON.stringify({ threadId, turnId })
              );
            expect(
              store
                ?.getTurnEvents(turnId)
                .flatMap(({ data }) => (data.type === 'turn-completed' ? [data.stopReason] : []))
            ).toEqual(['completed', 'length']);
          }
        }
      }
      const workspaceReader = openAdmittedWorkspaceReadDb(f.root, workspaceId);
      onTestFinished(() => workspaceReader.sqlite.close());
      const coverage = input.coveredScopeRefs;
      const firstCause = acceptedTurnStatus ? 'worker-final-status' : 'restart-native-recovery';
      expect(lease.attempt.terminalCause).toBe(firstCause);
      const command: NanoHostRecoveryReleaseInput = {
        ...input,
        grant,
        expectedRevision: root.revision,
        firstCause,
        acceptedWorkspace: input,
        abandonment: {
          actor: { kind: 'local', userId },
          missing: coverage.map((scopeRef) => ({ kind: 'evidence', scopeRef })),
          transcriptLoss: descriptor(loss),
          residual: { remoteCleanup: 'pending', cost: 'unknown' },
        },
        proof: {
          outcomeRef: `turn:${turnId}:${acceptedTurnStatus ?? 'failed'}`,
          inputDisposition: { kind: 'consumed', digest: consumeKey.resultFingerprint },
          cleanupDigest: sha256CanonicalJson([input.target, input.fenceRef]),
          drainAndRevocationDigest: sha256CanonicalJson([grant.operationId, 'drained']),
          handoffs: [
            ['terminal-publication', terminal],
            ['output', output],
            ['outside-workspace-collection', collection],
          ].map(([kind, step]) => {
            const occurrence = descriptor(step as ExecutionJournalIntent);
            return {
              kind: kind as ExecutionHandoff['kind'],
              owner: { kind: 'workspace', workspaceId },
              ref: `workspace-step/v1:${workspaceId}:${input.workspaceExecutionId}:${occurrence.stepId}`,
              digest: occurrence.digest,
            };
          }),
        },
      };
      const applyAbandonment = (request: NanoHostRecoveryReleaseInput) =>
        releaseCoreNanoHostRecoveryInDb(f.db, request, () => request.proof, {
          workspace: workspaceReader,
          native: native.sqlite,
        });
      const abandon = (request = command) =>
        f.db.sqlite.transaction(() => applyAbandonment(request)).immediate();
      const audit = () =>
        listServerAuditEvents(f.db).filter(
          ({ action }) => action === 'scheduler.scoped-abandonment'
        );
      const releaseCount = () =>
        f.db.sqlite
          .prepare(`SELECT count(*) FROM control_execution_steps WHERE execution_id=?
             AND (step_id='worker-terminal-release' OR step_id LIKE 'worker-terminal-release:%')`)
          .pluck()
          .get(grant.execution.executionId);
      if (acceptedTurnStatus) {
        const { abandonment: _abandonment, ...ordinaryRecovery } = command;
        expect(abandon(ordinaryRecovery)).toEqual({ state: 'unknown' });
        expect(inspectCoreNanoHostTerminalRelease(f.db, command)).toEqual({ state: 'absent' });
        expect(audit()).toEqual([]);
      }
      if (terminalCase?.decision === 'hold') {
        expect(abandon()).toEqual({ state: 'unknown' });
        expect(audit()).toEqual([]);
        expect(releaseCount()).toBe(0);
        expect(inspectCoreNanoHostTerminalRelease(f.db, command)).toEqual({ state: 'absent' });
        expect(readExecutionJournalRoot(f.db, grant.execution).exclusionRefs).toHaveLength(4);
        expect(readExecutionJournalRoot(f.db, grant.execution)).toEqual(root);
        expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId)).toEqual(lease.attempt);
        expect(readProduct(workspaceReader.sqlite, owner, 'turn', turnId)?.record.status).toBe(
          terminalCase.status
        );
        expect(place).toThrow('Execution placement has an unresolved writer.');
        return;
      }
      const originalAbandonment = command.abandonment!;
      expect(
        abandon({
          ...command,
          abandonment: {
            ...originalAbandonment,
            missing: [...originalAbandonment.missing.slice(1), originalAbandonment.missing[1]!],
          },
        })
      ).toEqual({ state: 'unknown' });
      expect(
        abandon({
          ...command,
          coveredScopeRefs: [...coverage, 'volume:outside-release'],
          abandonment: {
            ...originalAbandonment,
            missing: [
              ...originalAbandonment.missing,
              { kind: 'evidence', scopeRef: 'volume:outside-release' },
            ],
          },
        })
      ).toEqual({ state: 'conflict' });
      expect(
        abandon({
          ...command,
          proof: { ...command.proof, handoffs: command.proof.handoffs.slice(0, -1) },
        })
      ).toEqual({ state: 'unknown' });
      f.db.sqlite.prepare("UPDATE users SET status='disabled' WHERE id=?").run(userId);
      try {
        expect(() => abandon()).toThrow();
      } finally {
        f.db.sqlite.prepare("UPDATE users SET status='active' WHERE id=?").run(userId);
      }
      expect(() =>
        abandon({
          ...command,
          abandonment: { ...originalAbandonment, actor: { kind: 'session', userId } },
        })
      ).toThrow();
      f.db.sqlite.exec(`CREATE TEMP TRIGGER fail_abandon_close BEFORE UPDATE OF phase
        ON scheduler_execution_attempts WHEN NEW.phase = 'closed'
        BEGIN SELECT RAISE(ABORT, 'injected abandonment refusal'); END`);
      try {
        f.db.sqlite
          .transaction(() => {
            expect(() => applyAbandonment(command)).toThrow('injected abandonment refusal');
            expect(audit()).toEqual([]);
            expect(inspectCoreNanoHostTerminalRelease(f.db, command)).toEqual({
              state: 'absent',
            });
            expect(readExecutionJournalRoot(f.db, grant.execution)).toEqual(root);
            expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId)).toEqual(
              lease.attempt
            );
          })
          .immediate();
      } finally {
        f.db.sqlite.exec('DROP TRIGGER fail_abandon_close');
      }
      const settled = abandon();
      expect(settled.state).toBe('settled');
      if (settled.state !== 'settled') throw new Error('Core abandonment did not commit.');
      expect(audit()).toHaveLength(1);
      expect(readExecutionJournalInvocation(f.db, settled.receipt).control.outputRefs).toContain(
        audit()[0]!.id
      );
      expect(readExecutionJournalRoot(f.db, grant.execution).exclusionRefs).toEqual([
        'volume:outside-release',
      ]);
      expect(
        readExecutionJournalEndedStep(workspace, {
          execution: evidence.execution.ref,
          stepId: evidence.stepId,
        }).state
      ).toBe('unknown');
      expect(place().turnId).toBe(successorTurn);
      f.reopen();
      expect(abandon()).toEqual(settled);
      expect(
        abandon({
          ...command,
          abandonment: {
            ...originalAbandonment,
            residual: { remoteCleanup: 'unknown', cost: 'unknown' },
          },
        })
      ).toEqual({ state: 'conflict' });
      expect(audit()).toHaveLength(1);
      if (acceptedTurnStatus) {
        expect(releaseCount()).toBe(1);
        expect(store?.getTurnById(turnId).status).toBe('completed');
        expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId).terminalCause).toBe(
          lease.attempt.terminalCause
        );
      }
      return;
    }
    expect(() =>
      decide({
        ...input,
        workspaceSteps: {
          ...input.workspaceSteps,
          evidence: { ...input.workspaceSteps.evidence, stepId: 'missing-evidence' },
        },
      })
    ).toThrow();
    expect(() =>
      decide({
        ...input,
        workspaceSteps: {
          ...input.workspaceSteps,
          output: {
            ...input.workspaceSteps.output,
            digest: `sha256:${'f'.repeat(64)}`,
          },
        },
      })
    ).toThrow('Original Workspace release step conflicts.');
    expect(
      decide({
        ...input,
        target: { ...input.target, physicalEpoch: 'hepoch_019af584-ffff-7abc-8123-456789abcdef' },
      })
    ).toEqual({ state: 'unknown' });
    expect(readExecutionJournalRoot(f.db, grant.execution)).toEqual(root);
    expect(() => place()).toThrow('Execution placement has an unresolved writer.');
    const released = decide();
    expect(released.state).toBe('settled');
    expect(readExecutionJournalRoot(f.db, grant.execution).exclusionRefs).toEqual(
      outsideScope ? ['volume:outside-release'] : []
    );
    expect(place().turnId).toBe(successorTurn);
    f.reopen();
    expect(inspectCoreNanoHostTerminalRelease(f.db, input)).toEqual(released);
    expect(decide()).toEqual(released);
    expect(
      inspectCoreNanoHostTerminalRelease(f.db, { ...input, fenceRef: 'changed-fence' })
    ).toEqual({ state: 'conflict' });
  });

  it.each([
    ['releases only proved recovery scopes', false, false],
    ['releases only proved recovery scopes', true, false],
    ['holds an accepted recovery with only the four Workspace handoffs', false, true],
  ] as const)(
    '%s at the original Core revision (outside scope=%s)',
    async (_title, outsideScope, accepted) => {
      const f = journalFixture();
      onTestFinished(shutdownControlStoreWorkerClient);
      const { value: native } = await openAdmittedTestNanoHost(f.db);
      const workspaceId = testEntityId('ws', 'recovery-release');
      const threadId = testEntityId('th', 'recovery-release');
      const turnId = testEntityId('tu', 'recovery-release');
      const launchId = testEntityId('launch', 'recovery-release');
      const userId = ensureLocalUser(f.db);
      const triggerActor = { kind: 'user' as const, id: userId };
      recordWorkspaceOwnerMembership({ coreDb: f.db, workspaceId, ownerUserId: userId });
      const entry = createSchedulerAdmissionEntry(f.db, {
        queueEntryId: 'recovery-release-queue',
        backendId: 'nanohost',
        workspaceId,
        threadId,
        turnId,
        inputRef: schedulerFixtureInput(workspaceId, turnId, 'Original recovery input.'),
        triggerActor,
        requestedAgentId: 'agent_worker',
      });
      const attempt = await submitTestNanoHostWorkerLease(
        f.db,
        entry,
        'recovery-original-binding',
        {
          launchId,
          packageSnapshotId: 'recovery-original-input',
          workerControlTokenHash: 'a'.repeat(64),
          workerInferenceTokenHash: 'b'.repeat(64),
          workerCapabilityTokenHash: 'c'.repeat(64),
        },
        { placementDeploymentId: readDataRootLayoutMarker(f.root).deploymentId }
      );
      if (accepted) {
        expect(
          acceptSchedulerExecutionObservation(f.db, {
            ...schedulerExecutionCorrelation(attempt),
            disposition: 'accepted',
            execution: 'running',
            fenceRef: null,
            outcomeRef: null,
          })
        ).toMatchObject({ disposition: 'accepted' });
        expect(hasCoreWorkerFinalIntake(f.db, attempt.attemptId)).toBe(false);
      }
      const firstCause = 'restart-native-recovery';
      const outcomeRef = `turn:${turnId}:interrupted`;
      const observedAt = new Date(Date.parse(attempt.deadline!) + 1_000).toISOString();
      markSchedulerExecutionAttemptClosing(f.db, {
        attemptId: attempt.attemptId,
        cause: firstCause,
        outcomeRef,
        now: () => observedAt,
      });
      const { lease } = readRetainedNanoHostSubmission(f.db, attempt.attemptId)!;
      const { grant } = lease;
      // The original lease precedes this connection in the original physical Epoch.
      // Native verifies the exact Stop independently of the Core release fixture.
      await mutateAdmittedTestNanoHost(f.db, (sqlite) => {
        sqlite
          .prepare(`UPDATE nanohost_runtime_targets
          SET connection_generation=connection_generation+1
          WHERE target_id=?`)
          .run(`test-target-${turnId}`);
        const targetRow = getNanoHostRuntimeTarget({ sqlite }, `test-target-${turnId}`)!;
        const incarnationId = testEntityId('sbxi', attempt.attemptId);
        sqlite
          .prepare(
            'UPDATE worker_backend_sessions SET original_placement_json = ? WHERE attempt_id = ?'
          )
          .run(
            JSON.stringify({
              schemaVersion: 1,
              dbGeneration: 1,
              sandboxId: incarnationId,
              incarnationId,
              attachment: { kind: 'compute-only' },
              hostId: targetRow.identityId,
              hostStoreId: targetRow.receiptStoreId,
              deploymentId: targetRow.deploymentId,
              targetId: targetRow.targetId,
              originalEpoch: targetRow.physicalEpoch,
            }),
            attempt.attemptId
          );
      });
      const target = readAdmittedTestNanoHost(f.db, (sqlite) =>
        getNanoHostRuntimeTarget({ sqlite }, `test-target-${turnId}`)
      )!;
      const cleanup = async () => {
        for (const stage of [
          { kind: 'transition', toState: 'cleanup-pending', target },
          { kind: 'transition', toState: 'physical-cleaned', target },
          { kind: 'finish-cleanup' },
        ] as const) {
          const { session, proof, creator } = readAdmittedTestNanoHost(f.db, (sqlite) => {
            const recovered = readNanoHostRecoveryLease(sqlite, lease);
            return {
              ...recovered,
              creator: readNanoHostCreatorForSession({ sqlite }, recovered.session),
            };
          });
          const occurrence = prepareNanoHostCleanupOccurrence(
            session,
            creator,
            target,
            'sandbox.delete'
          );
          const ack = await native.owner.classifyRecovery({
            ...stage,
            ...(stage.kind !== 'transition'
              ? {}
              : stage.toState === 'cleanup-pending'
                ? { cleanupOccurrence: occurrence }
                : {
                    cleanupResult: {
                      kind: 'deleted' as const,
                      requestId: occurrence.deleteRequestId,
                    },
                  }),
            lease,
            expectedSession: session,
            expectedRecovery: proof,
            observedAt,
          });
          expect(ack.state).toBe('ready');
        }
      };
      if (outsideScope) addTerminalReleaseTestScope(f, grant);
      const root = readExecutionJournalRoot(f.db, grant.execution);
      // This writer test supplies the Workspace owner's commitments at the admitted peer boundary.
      const kinds = [
        'terminal-publication',
        'output',
        'evidence',
        'outside-workspace-collection',
      ] as const;
      const handoffs: ExecutionHandoff[] = kinds.map((kind) => ({
        kind,
        owner: { kind: 'workspace', workspaceId },
        ref: `workspace:${turnId}:${kind}`,
        digest: sha256CanonicalJson([turnId, kind]),
      }));
      const input: NanoHostRecoveryReleaseInput = {
        attemptId: attempt.attemptId,
        grant,
        expectedRevision: root.revision,
        firstCause,
        target: {
          targetId: target.targetId,
          identityId: target.identityId,
          deploymentId: target.deploymentId,
          connectionGeneration: target.connectionGeneration,
          physicalEpoch: target.physicalEpoch,
        },
        fenceRef: `worker-backend:${attempt.attemptId}:${observedAt}`,
        coveredScopeRefs: root.exclusionRefs.filter((scope) => !scope.startsWith('volume:')),
        proof: {
          outcomeRef,
          inputDisposition: {
            kind: 'consumed',
            digest: sha256CanonicalJson([grant.operationId, 'consumed']),
          },
          cleanupDigest: sha256CanonicalJson({ grant, target, observedAt }),
          drainAndRevocationDigest: sha256CanonicalJson([grant.operationId, 'drained-revoked']),
          handoffs,
        },
      };
      const readProof = vi.fn<Parameters<typeof releaseCoreNanoHostRecoveryInDb>[2]>((current) => {
        const receipt = readAdmittedTestNanoHost(f.db, (sqlite) =>
          readNanoHostPhysicalCleanupReceipt(sqlite, current, target, (session) =>
            verifyNanoHostCleanupSubmitPlacement(f.db, sqlite, current, session)
          )
        );
        if (!receipt || receipt.session.state !== 'cleaned') return null;
        return {
          ...input.proof,
          cleanupDigest: sha256CanonicalJson({
            grant: receipt.grant,
            target: receipt.target,
            observedAt: receipt.observedAt,
          }),
        };
      });
      const decide = (command = input) =>
        f.db.sqlite
          .transaction(() => releaseCoreNanoHostRecoveryInDb(f.db, command, readProof))
          .immediate();
      const successorTurn = testEntityId('tu', 'recovery-release-next');
      const successor = createSchedulerAdmissionEntry(f.db, {
        ...entry,
        queueEntryId: 'recovery-release-next',
        threadId: testEntityId('th', 'recovery-release-next'),
        turnId: successorTurn,
        inputRef: schedulerFixtureInput(workspaceId, successorTurn, 'Next Workspace Turn.'),
      });
      const claim = () =>
        createSchedulerExecutionAttempt(f.db, { entry: successor, preparationInput: {} });
      expect(() => claim()).toThrow('Execution placement has an unresolved writer.');
      expect(decide()).toEqual({ state: 'unknown' });
      await cleanup();
      if (accepted) {
        expect(decide()).toEqual({ state: 'unknown' });
        expect(readExecutionJournalRoot(f.db, grant.execution)).toEqual(root);
        expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId)).toEqual(lease.attempt);
        expect(inspectCoreNanoHostTerminalRelease(f.db, input)).toEqual({ state: 'absent' });
        expect(() => claim()).toThrow('Execution placement has an unresolved writer.');
        return;
      }
      // Durable Scheduler Design, Governed Attempt Abandonment, owns this typed release outcome.
      // The shared Core writer owner names a stale original revision as a revision conflict.
      expect(decide({ ...input, expectedRevision: root.revision + 1 })).toEqual({
        state: 'conflict',
        refusal: 'revision_conflict',
      });
      expect(
        decide({ ...input, proof: { ...input.proof, cleanupDigest: 'f'.repeat(64) } })
      ).toEqual({
        state: 'unknown',
      });
      expect(readExecutionJournalRoot(f.db, grant.execution)).toEqual(root);
      expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId)).toEqual(lease.attempt);
      expect(() => claim()).toThrow('Execution placement has an unresolved writer.');
      f.db.sqlite.exec(`CREATE TEMP TRIGGER fail_recovery_close BEFORE UPDATE OF phase
        ON scheduler_execution_attempts WHEN NEW.phase = 'closed'
        BEGIN SELECT RAISE(ABORT, 'injected attempt-close refusal'); END`);
      try {
        f.db.sqlite
          .transaction(() => {
            expect(() => releaseCoreNanoHostRecoveryInDb(f.db, input, readProof)).toThrow(
              'injected attempt-close refusal'
            );
            expect(readExecutionJournalRoot(f.db, grant.execution)).toEqual(root);
            expect(inspectCoreNanoHostTerminalRelease(f.db, input)).toEqual({ state: 'absent' });
            expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId)).toEqual(
              lease.attempt
            );
          })
          .immediate();
      } finally {
        f.db.sqlite.exec('DROP TRIGGER fail_recovery_close');
      }
      const released = decide();
      expect(released.state).toBe('settled');
      const after = readExecutionJournalRoot(f.db, grant.execution);
      expect(after.exclusionRefs).toEqual(outsideScope ? ['volume:outside-release'] : []);
      expect(after.terminalCause).toBe(firstCause);
      expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId)).toMatchObject({
        phase: 'closed',
        terminalCause: firstCause,
        deadline: attempt.deadline,
        fenceRef: input.fenceRef,
        outcomeRef,
      });
      expect(claim().turnId).toBe(successorTurn);
      await shutdownControlStoreWorkerClient();
      f.reopen();
      await openAdmittedTestNanoHost(f.db);
      readProof.mockClear();
      expect(inspectCoreNanoHostTerminalRelease(f.db, input)).toEqual(released);
      expect(decide()).toEqual(released);
      expect(decide({ ...input, fenceRef: 'changed-fence' })).toEqual({ state: 'conflict' });
      expect(readProof).not.toHaveBeenCalled();
      expect(readExecutionJournalRoot(f.db, grant.execution)).toEqual(after);
    }
  );

  it('decides the first NanoHost submission after acknowledged session.open and inspects a lost ACK without redispatch', async () => {
    const f = journalFixture();
    const workspaceId = testEntityId('ws', 'first-submission');
    const workspace = openWorkspaceDb(f.root, workspaceId);
    onTestFinished(() => workspace.sqlite.close());
    applyScopedMigrations(workspace);
    f.db.sqlite.pragma('synchronous = FULL');
    const userId = ensureLocalUser(f.db);
    const triggerActor = { kind: 'user' as const, id: userId };
    recordWorkspaceOwnerMembership({ coreDb: f.db, workspaceId, ownerUserId: userId });
    const pkg = await recordTestAgentEnvironmentPackage(workspace, {
      suffix: 'first_submit',
      triggerActor,
      workspaceInputIds: ['repo'],
    });
    const { launchId, threadId, turnId } = pkg.scope;
    const createdAt = '2026-11-20T08:00:00.000Z';
    const observedAt = '2026-11-20T08:00:05.000Z';
    const firstDeadline = '2026-11-20T10:00:05.000Z';
    const now = () => createdAt;
    const inputRef = pkg.snapshotId;
    const bindingRef = 'sandbox-binding-first-submit';
    const attemptId = testEntityId('attempt', 'first-submit');
    const operationId = commandInputHash({ attemptId, inputRef, operation: 'submit' });
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => vi.useRealTimers());
    vi.setSystemTime(new Date(createdAt));
    const entry = createSchedulerAdmissionEntry(f.db, {
      backendId: 'nanohost',
      queueEntryId: 'first-submit-queue',
      requestedAgentId: pkg.agent.agentId,
      triggerActor,
      workspaceId,
      threadId,
      turnId,
      inputRef: schedulerFixtureInput(workspaceId, turnId, 'Submit the original Work input.'),
      now,
    });
    createSchedulerExecutionAttempt(f.db, { entry, attemptId, preparationInput: {}, now });
    bindSchedulerExecutionAttemptSession(f.db, { attemptId, launchId, now });
    const attempt = finalizeSchedulerExecutionAttemptInput(f.db, {
      attemptId,
      inputRef,
      bindingRef,
      now,
    });
    const native = openNanoHostTestOwner();
    const placement = {
      runtimeTargetId: 'first-submit-target',
      identityId: 'first-submit-identity',
      deploymentId: readDataRootLayoutMarker(f.root).deploymentId,
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
      connectionGeneration: 1,
    };
    const target = {
      targetId: placement.runtimeTargetId,
      identityId: placement.identityId,
      deploymentId: placement.deploymentId,
    };
    await native.transition({ kind: 'allocate', ...target, observedAt: createdAt });
    await native.transition({
      kind: 'ready',
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      ...target,
      connectionGeneration: placement.connectionGeneration,
      physicalEpoch: placement.physicalEpoch,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      observedAt: createdAt,
    });
    const physical = {
      backendKind: 'openshell',
      backendVersion: '0.0.80',
      workerSessionId: nanoHostBackendSessionId(testEntityId('sbxi', 'first-submit-sandbox')),
    };
    const input = { attemptId, observedAt, placement };
    const submit = (command = input) =>
      f.db.sqlite
        .transaction(() =>
          admitNanoHostFirstSubmissionInDb(
            f.db,
            ControlNanoHostFirstSubmissionInputSchema.parse(command),
            { nanoHost: native, workspace }
          )
        )
        .immediate();
    const history = () => ({
      attempts: f.db.sqlite
        .prepare('SELECT * FROM scheduler_execution_attempts ORDER BY attempt_id')
        .all(),
      roots: f.db.sqlite.prepare('SELECT * FROM control_executions ORDER BY id').all(),
      steps: f.db.sqlite
        .prepare('SELECT * FROM control_execution_steps ORDER BY execution_id, ordinal')
        .all(),
    });
    const before = history();
    const refused = (command = input) => {
      expect(() => submit(command)).toThrow('The original execution grant is unavailable.');
      expect(history()).toEqual(before);
    };
    refused(); // No physical backend record.
    native.setup((sqlite) => {
      const owner = { sqlite };
      recordWorkerBackendSessionMaterializing(
        f.db,
        {
          identity: {
            launchId,
            backendKind: physical.backendKind,
            backendSessionId: physical.workerSessionId,
            deploymentId: placement.deploymentId,
            packageSnapshotId: inputRef,
            runtimeTargetId: placement.runtimeTargetId,
            stagingDirectoryRef: 'first-submit/staging',
            transientProviderInstanceId: null,
          },
          backendVersion: physical.backendVersion,
          backendLineage: { kind: 'reference', imageRef: 'test-image' },
          lineage: { workspaceId, threadId, turnId },
          sandboxBindingRef: bindingRef,
          now,
        },
        { owner, attempt }
      );
      transitionWorkerBackendSessionState(owner, {
        attemptId,
        fromState: 'materializing',
        toState: 'materialized',
        now,
      });
      markWorkerBackendWorkspaceHandoffComplete(owner, { attemptId, now });
    });
    refused(); // Native's completed handoff alone cannot prove Workspace rows.
    const inputSnapshots = buildWorkspaceInputSnapshots({
      backendCapabilities: ['trusted-worker-inference-relay'],
      backendKind: physical.backendKind,
      createdAt,
      environmentPackage: pkg,
    });
    workspace.sqlite
      .transaction(() =>
        applyWorkspaceBackendHandoffInDb(workspace, {
          workspaceId,
          inputSnapshots,
          materializationRecords: buildWorkspaceMaterializationRecords({
            createdAt,
            inputSnapshots,
            materialization: {
              backendKind: physical.backendKind,
              backendStatus: { health: 'ready', version: physical.backendVersion },
              packageSnapshotId: inputRef,
              requiredCapabilities: pkg.backend.requiredCapabilities,
              sandbox: { name: physical.workerSessionId, state: 'created' },
              workspaceInputs: pkg.workspace.inputs.map(({ id, target }) => ({ id, target })),
            },
          }),
        })
      )
      .immediate();
    refused({ ...input, placement: { ...placement, connectionGeneration: 2 } });
    vi.setSystemTime(new Date('2026-11-20T08:00:01.000Z'));
    const sessionOpenOperation = commandInputHash({
      attemptId,
      operation: 'session.open',
      body: { launchId, threadId, workspaceId },
    });
    const pending = recordSchedulerExecutionOperation(f.db, {
      attemptId,
      operationId: sessionOpenOperation,
    });
    expect(pending).toMatchObject({ operationId: sessionOpenOperation, disposition: 'unknown' });
    vi.setSystemTime(new Date('2026-11-20T08:00:02.000Z'));
    const unsettled = history();
    expect(() => submit({ ...input, observedAt: new Date().toISOString() })).toThrow(
      'Original execution clock is unavailable or expired.'
    );
    expect(history()).toEqual(unsettled);
    const accepted = acceptSchedulerExecutionObservation(f.db, {
      ...schedulerExecutionCorrelation(pending),
      disposition: 'accepted',
      execution: 'pending',
      fenceRef: null,
      outcomeRef: null,
    });
    expect(accepted).toMatchObject({ operationId: sessionOpenOperation, disposition: 'accepted' });
    vi.setSystemTime(new Date(observedAt));
    const prepared = history();
    expect(() => submit({ ...input, observedAt: '2026-11-20T08:25:00.000Z' })).toThrow(
      'Original execution clock or admission is unavailable.'
    );
    expect(history()).toEqual(prepared);
    const first = submit();
    expect(first).toMatchObject({
      state: 'admitted-now',
      attempt: {
        attemptId,
        launchId,
        inputRef,
        bindingRef,
        operationId,
        deadline: firstDeadline,
      },
    });
    expect(readRetainedNanoHostSubmission(f.db, attemptId)?.lease.grant).toMatchObject({
      operationId,
      generation: '1',
      deadline: firstDeadline,
    });
    const execution = { owner: { kind: 'server' as const }, executionId: attemptId };
    expect(await f.reader.readExecution(execution)).toMatchObject({
      fingerprint: entry.inputHash,
      workId: turnId,
      exclusionRefs: [
        `workspace:${workspaceId}`,
        `thread:${threadId}`,
        `turn:${turnId}`,
        `session:${launchId}`,
      ],
    });
    expect(await f.reader.readEndedSteps(execution)).toMatchObject([
      {
        ref: { execution, stepId: 'submit' },
        control: {
          kind: 'admit',
          actor: triggerActor,
          inputRefs: [inputRef],
          invocationId: operationId,
        },
        span: { startTimeUnixNano: BigInt(Date.parse(observedAt)) * 1_000_000n },
      },
    ]);
    const retained = history();
    f.reopen();
    await native.reopen();
    native.setup((sqlite) =>
      transitionWorkerBackendSessionState(
        { sqlite },
        { attemptId, fromState: 'materialized', toState: 'launching', now: () => observedAt }
      )
    );
    expect(submit({ ...input, observedAt: '2026-11-20T10:01:00.000Z' })).toEqual({
      state: 'inspect-original',
      attempt: first.attempt,
    });
    const dispatch = vi.fn(async () => undefined);
    await expect(
      withPreparedWorkerSubmission(
        {
          coreDb: f.db,
          attemptId,
          inputRef,
          bindingRef,
          now: () => '2026-11-20T10:01:00.000Z',
          native: {
            admit: async ({ observedAt }) =>
              submit({ ...input, observedAt: observedAt ?? input.observedAt }),
          },
        },
        dispatch
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(dispatch).not.toHaveBeenCalled();
    expect(() =>
      submit({
        ...input,
        placement: { ...placement, physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef' },
      })
    ).toThrow('Execution grant conflicts with its original operation.');
    expect(history()).toEqual(retained);
  });

  it.each(['intent', 'unknown'] as const)(
    'acknowledges an exact image outcome on the original %s acquisition and inspects it after reopen',
    async (initialState) => {
      const f = journalFixture();
      onTestFinished(shutdownControlStoreWorkerClient);
      let { value: native } = await openAdmittedTestNanoHost(f.db);
      const identity = {
        targetId: 'fixture-selected-target',
        identityId: 'fixture-selected-target',
        deploymentId: readDataRootLayoutMarker(f.root).deploymentId,
      };
      const target = {
        ...identity,
        connectionGeneration: 1,
        physicalEpoch: 'hepoch_019af584-0002-7abc-8123-456789abcdef',
      };
      const admit = async (selectedTarget: typeof target) => {
        const observedAt = new Date().toISOString();
        await expect(
          transitionAdmittedNanoHostRuntimeTarget(native, {
            ...identity,
            kind: 'allocate',
            observedAt,
          })
        ).resolves.toMatchObject({
          state: 'ready',
          value: { connectionGeneration: selectedTarget.connectionGeneration },
        });
        await expect(
          transitionAdmittedNanoHostRuntimeTarget(native, {
            ...selectedTarget,
            kind: 'ready',
            receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
            observedAt,
            ready: true,
            freshEmpty: true,
            predecessorFenced: true,
          })
        ).resolves.toMatchObject({ state: 'ready', value: { ready: true } });
      };
      await admit(target);
      const candidate = {
        authoredArtifactId: testEntityId('ar', 'original-image'),
        authoredArtifactVersion: 1,
        authoredContentDigest: `sha256:${'d'.repeat(64)}`,
        inputDigest: `sha256:${'e'.repeat(64)}`,
      } as const;
      const intent = f.intent();
      const ref = {
        execution: {
          owner: { kind: 'server' as const },
          executionId: intent.execution.ref.executionId,
        },
        stepId: intent.stepId,
      };
      const admission = {
        kind: 'image-intent' as const,
        objectId: intent.carriage.requestId!,
        imageReference: `registry.example/journal@sha256:${'f'.repeat(64)}`,
        workId: intent.execution.workId,
        actor: { kind: 'user' as const, id: ensureLocalUser(f.db) },
        target,
        settlementMeta: { operation: 'image.acquire' as const, ...candidate },
      };
      const receiptStoreId = TEST_CREATE_RECEIPT_STORE_ID;
      const expectedTenure = { ...target, receiptStoreId, connectionId: randomUUID() };
      const originalKey = {
        kind: 'host-desired-object' as const,
        scope: target.targetId,
        key: admission.objectId,
      };
      const admitImage = async () =>
        JSON.parse(
          (await publishCoreJournal(
            f.db,
            admission,
            { expectedTenure, originalKey },
            imageContext(ref.execution.executionId, ref.stepId, intent.control.invocationId)
          ))!
        );
      const first = await admitImage();
      expect(first).toMatchObject({ admission: 'fresh', stepState: 'intent' });
      expect(first.invocationJson).toContain(intent.control.invocationId);
      if (initialState === 'unknown')
        await publishCoreJournal(f.db, { kind: 'image-abandon', ref, accepted: true });

      const settlement = {
        ...candidate,
        requestId: intent.carriage.requestId,
        operation: 'image.acquire',
        outcome:
          initialState === 'intent'
            ? { kind: 'success', imageDigest: `sha256:${'f'.repeat(64)}` }
            : { kind: 'failure', failureCode: 'effect_failed' },
      } as const;
      const submit = (value = settlement, selectedTarget = target, original = ref) =>
        publishCoreJournal(
          f.db,
          ControlCoreImageResultSchema.parse({
            kind: 'image-result',
            ref: original,
            settlement: value,
            target: selectedTarget,
          })
        );
      const sync = (seq: number, appliedRevision: number, objects: unknown[]) =>
        publishCoreJournal(
          f.db,
          {
            kind: 'host-desired-objects',
            mutation: {
              kind: 'apply-sync',
              targetId: target.targetId,
              observer: {
                identityId: target.identityId,
                deploymentId: target.deploymentId,
                receiptStoreId,
              },
              inventory: HostObjectInventorySchema.parse({
                schemaVersion: 1,
                session: {
                  connectionGeneration: 1,
                  physicalEpoch: target.physicalEpoch,
                  receiptStoreId,
                },
                seq,
                appliedRevision,
                health: { status: 'healthy', ownerReviewLagMs: 0 },
                objects,
              }),
            },
          },
          { expectedTenure }
        );
      const run = JSON.parse((await sync(1, 0, []))!);
      expect(run.objects).toContainEqual(
        expect.objectContaining({ id: admission.objectId, kind: 'image', want: 'run' })
      );
      const status =
        initialState === 'intent'
          ? { phase: 'succeeded', result: { digest: `sha256:${'f'.repeat(64)}` } }
          : { phase: 'failed', cause: 'effect_failed', residue: 'none' };
      await sync(2, run.revision, [
        { ...status, id: admission.objectId, kind: 'image', attempt: 1 },
      ]);
      const digest = commandInputHash(settlement);
      expect(await submit()).toBe(digest);
      const root = await f.reader.readExecution(ref.execution);
      const steps = await f.reader.readEndedSteps(ref.execution);
      expect(root).toMatchObject(
        initialState === 'intent'
          ? { phase: 'closed', exclusionRefs: [] }
          : {
              phase: 'closing',
              exclusionRefs: [
                `native-image-invocation/v1:${ref.execution.executionId}:${ref.stepId}`,
              ],
            }
      );
      expect(steps).toHaveLength(initialState === 'intent' ? 1 : 2);
      expect(steps[0]).toMatchObject({
        state: initialState === 'intent' ? 'completed' : 'unknown',
        control: { outputRefs: initialState === 'intent' ? [digest] : [] },
      });
      if (initialState === 'unknown')
        expect(await f.reader.readLinkedInspections(ref)).toMatchObject([
          {
            inspectedStep: ref,
            inspection: {
              state: 'failed',
              control: { outputRefs: [digest], kind: 'consume-receipt' },
            },
          },
        ]);

      await shutdownControlStoreWorkerClient();
      f.reopen();
      ({ value: native } = await openAdmittedTestNanoHost(f.db));
      const inspected = readCoreImageAcquisitionRef(f.db, settlement.requestId);
      expect(inspected).toEqual(ref);
      expect(readCoreImageAcquisitionRef(f.db, '0'.repeat(64))).toBeNull();
      expect(await submit(settlement, target, inspected!)).toBe(digest);
      await expect(
        submit({
          ...settlement,
          outcome: { kind: 'success', imageDigest: `sha256:${'9'.repeat(64)}` },
        })
      ).rejects.toBeInstanceOf(WorkerImageSettlementConflict);
      await expect(
        submit({ ...settlement, inputDigest: `sha256:${'8'.repeat(64)}` })
      ).rejects.toBeInstanceOf(WorkerImageSettlementConflict);
      await expect(
        submit(settlement, { ...target, identityId: 'different-identity' })
      ).rejects.toThrow('Image execution provenance is unavailable.');
      await expect(
        submit(settlement, target, { ...ref, stepId: 'wrong-step' })
      ).rejects.toBeInstanceOf(WorkerImageSettlementConflict);
      const snapshot = () => ({
        roots: f.db.sqlite.prepare('SELECT * FROM control_executions').all(),
        steps: f.db.sqlite.prepare('SELECT * FROM control_execution_steps ORDER BY ordinal').all(),
        desired: f.db.sqlite.prepare('SELECT * FROM host_desired_objects').all(),
        receipts: f.db.sqlite
          .prepare('SELECT * FROM idempotency_requests ORDER BY receipt_seq')
          .all(),
      });
      const before = snapshot();
      const repeated = await admitImage();
      expect(repeated).toMatchObject({
        admission: 'replay',
        stepState: initialState === 'intent' ? 'completed' : 'unknown',
      });
      expect(repeated.invocationJson).toBe(first.invocationJson);
      expect(snapshot()).toStrictEqual(before);
      const reconnected = { ...target, connectionGeneration: 2 };
      await admit(reconnected);
      expect(await submit(settlement, reconnected, inspected!)).toBe(digest);
      await expect(submit()).rejects.toThrow('Image execution provenance is unavailable.');
      expect(await f.reader.readExecution(ref.execution)).toEqual(root);
      expect(await f.reader.readEndedSteps(ref.execution)).toEqual(steps);
    }
  );

  it('round-trips exact typed root, invocation and ended span without a Workspace', async () => {
    expect(CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION).toBe('core-image-acquire/v1');
    const f = journalFixture();
    const intent = f.intent();
    const admitted = controlStoreFor(f.db.sqlite).write(() =>
      writeExecutionJournalIntent(f.db, intent)
    );
    expect(admitted.control).toStrictEqual(intent.control);
    expect(admitted.carriage).toStrictEqual(intent.carriage);
    expect(admitted.clock.processWitness).not.toBe('');
    expect(typeof admitted.clock.admittedUnixNano).toBe('bigint');
    expect(typeof admitted.clock.admittedMonotonicNano).toBe('bigint');
    expect(admitted.remainingMs).toBeGreaterThan(0);
    expect(admitted.remainingMs).toBeLessThanOrEqual(60_001);
    expect(await f.reader.readExecution(intent.execution.ref)).toMatchObject({
      span: intent.execution.span,
      openSteps: [admitted.ref],
    });
    const outcome = await ending(f, intent);
    const ended = controlStoreFor(f.db.sqlite).write(() =>
      settleExecutionJournalStep(f.db, outcome)
    );
    expect(ended.span).toStrictEqual(outcome.span);
    expect(ended.rootSpanId).toBe(intent.execution.span.spanId);
    expect(ended.control).toStrictEqual({ ...intent.control, outputRefs: outcome.outputRefs });
    f.reopen();
    expect(await f.reader.readEndedSteps(intent.execution.ref)).toStrictEqual([ended]);
    expect(await f.reader.readEndedSteps(intent.execution.ref)).toStrictEqual([ended]);
    expect(await f.reader.readInvocation(admitted.ref)).toMatchObject({
      state: 'completed',
      clock: admitted.clock,
      remainingMs: 0,
    });
    expect(await f.reader.readExecution(intent.execution.ref)).toMatchObject({
      span: intent.execution.span,
      openSteps: [],
    });
    expect(
      readdirSync(f.root, { recursive: true }).filter((path) => String(path).endsWith('.sqlite'))
    ).toEqual([join('server', 'db', 'core.sqlite')]);
  });

  it('refuses changed input under the original invocation without changing its retained authority', async () => {
    const f = journalFixture();
    const intent = f.intent();
    const first = controlStoreFor(f.db.sqlite).write(() =>
      writeExecutionJournalIntent(f.db, intent)
    );
    const before = await f.reader.readExecution(intent.execution.ref);
    expect(() =>
      controlStoreFor(f.db.sqlite).write(() =>
        writeExecutionJournalIntent(f.db, {
          ...intent,
          control: { ...intent.control, fingerprint: 'c'.repeat(64) },
        })
      )
    ).toThrow();
    expect(await f.reader.readExecution(intent.execution.ref)).toStrictEqual(before);
    const after = await f.reader.readInvocation(first.ref);
    expect(after.control).toStrictEqual(first.control);
    expect(after.clock).toStrictEqual(first.clock);
    expect(after.remainingMs).toBeLessThanOrEqual(first.remainingMs);
    expect(await f.reader.readEndedSteps(intent.execution.ref)).toEqual([]);
  });

  it('retains concurrent per-step targets and conditions settlement on the current execution revision', async () => {
    const f = journalFixture();
    const first = f.intent();
    const second = f.intent(2);
    const local = { ...second, control: { ...second.control, target: null } };
    const a = controlStoreFor(f.db.sqlite).write(() => writeExecutionJournalIntent(f.db, first));
    const b = controlStoreFor(f.db.sqlite).write(() => writeExecutionJournalIntent(f.db, local));
    f.reopen();
    const currentSteps = (await f.reader.readExecution(first.execution.ref)).openSteps;
    expect(currentSteps).toHaveLength(2);
    expect(currentSteps).toEqual(expect.arrayContaining([a.ref, b.ref]));
    expect((await f.reader.readInvocation(a.ref)).control.target).toEqual(first.control.target);
    expect((await f.reader.readInvocation(b.ref)).control.target).toBeNull();
    const endA = await ending(f, first);
    const staleB = await ending(f, local);
    controlStoreFor(f.db.sqlite).write(() =>
      settleExecutionJournalStep(f.db, {
        ...endA,
        nextPhase: 'closing',
        terminalCause: 'authority-revoked',
      })
    );
    expect(() =>
      controlStoreFor(f.db.sqlite).write(() => settleExecutionJournalStep(f.db, staleB))
    ).toThrow();
    expect((await f.reader.readInvocation(b.ref)).state).toBe('intent');
    expect((await f.reader.readExecution(first.execution.ref)).openSteps).toEqual([b.ref]);
    f.reopen();
    const currentB = await ending(f, local);
    controlStoreFor(f.db.sqlite).write(() =>
      settleExecutionJournalStep(f.db, {
        ...currentB,
        nextPhase: 'closing',
        terminalCause: 'late-observation',
      })
    );
    expect(await f.reader.readExecution(first.execution.ref)).toMatchObject({
      openSteps: [],
      phase: 'closing',
      terminalCause: 'late-observation',
    });
    expect(await f.reader.readEndedSteps(first.execution.ref)).toHaveLength(2);
  });

  it('settles delayed Harness and Artifact siblings and the acknowledged Harness wait parent', async () => {
    const f = journalFixture();
    onTestFinished(shutdownControlStoreWorkerClient);
    const actor = { kind: 'user' as const, id: ensureLocalUser(f.db) };
    const store = new FsStore({ dataRoot: f.root });
    const workspace = await store.createWorkspace('Original child results');
    recordWorkspaceOwnerMembership({
      coreDb: f.db,
      workspaceId: workspace.id,
      ownerUserId: actor.id,
    });
    const thread = await store.createThread(workspace.id, 'Sibling observations');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Test both child results',
      actor,
      null,
      { agentId: 'agent_codex_host', executorKind: 'worker', status: 'pending' }
    );
    const launchId = allocateEntityId('launch');
    const attemptId = allocateEntityId('attempt');
    admitTestWorkerTurn(store, turn, launchId, { attemptId });
    const db = openWorkspaceDb(f.root, workspace.id);
    onTestFinished(() => db.sqlite.close());

    const execution: ExecutionJournalAdmission = {
      ...f.execution,
      ref: {
        owner: { kind: 'workspace', workspaceId: workspace.id },
        executionId: 'workspace-execution',
      },
      definitionVersion: WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
      workId: turn.id,
      exclusionRefs: [attemptId, 'original-binding'],
    };
    const child = (
      id: number,
      kind: ExecutionJournalIntent['control']['kind'],
      operation: string
    ): ExecutionJournalIntent => {
      const draft = f.intent(id);
      return {
        ...draft,
        execution,
        control: {
          ...draft.control,
          definitionVersion: execution.definitionVersion,
          kind,
          workId: turn.id,
          operationId: draft.carriage.requestId,
          attemptId,
          actor,
          authorityRefs: [turn.id, launchId, attemptId],
        },
        carriage: { ...draft.carriage, operation, bindingRef: 'original-binding' },
      };
    };
    const harness = child(1, 'deliver-start', 'turn.start');
    const artifact = child(2, 'collect', 'file.export');
    const inspected = (intent: ExecutionJournalIntent) => ({
      execution: intent.execution.ref,
      stepId: intent.stepId,
    });
    const consume = (
      intent: ExecutionJournalIntent,
      result: string,
      id: number
    ): ExecutionJournalIntent => {
      const draft = child(id, 'consume-receipt', intent.carriage.operation);
      return {
        ...draft,
        carriage: intent.carriage,
        inspectedStep: inspected(intent),
        control: {
          ...intent.control,
          kind: 'consume-receipt',
          target: null,
          invocationId: draft.control.invocationId,
          inputRefs: [result],
          fingerprint: commandInputHash({ child: intent.control.fingerprint, result }),
          deadlineUnixNano: null,
        },
        span: {
          ...draft.span,
          links: [
            {
              traceId: intent.span.traceId,
              spanId: intent.span.spanId,
              flags: intent.span.flags,
              attributes: [],
              droppedAttributesCount: 0,
            },
          ],
        },
      };
    };
    const harnessResult = commandInputHash({ disposition: 'succeeded' });
    const artifactResult = commandInputHash({ export: 'completed' });
    const harnessConsume = consume(harness, harnessResult, 3);
    const artifactConsume = consume(artifact, artifactResult, 4);
    const root = () => readExecutionJournalRoot(db, execution.ref);
    const end = (
      intent: ExecutionJournalIntent,
      outcome: string[],
      snapshot: ReturnType<typeof root>
    ): ExecutionJournalSettlement => ({
      ref: inspected(intent),
      expectedExecutionRevision: snapshot.revision,
      observedChild: {
        control: intent.control,
        parent: intent.parent,
        carriage: intent.carriage,
        inspectedStep: intent.inspectedStep,
      },
      state: 'completed',
      outputRefs: outcome,
      span: {
        ...intent.span,
        endTimeUnixNano: intent.span.startTimeUnixNano + 1_000_000n,
        status: { code: 'OK' },
      },
      nextPhase: snapshot.phase,
      terminalCause: snapshot.terminalCause,
      exclusionRefs: snapshot.exclusionRefs,
    });
    const settle = (input: ExecutionJournalSettlement, companion?: ExecutionJournalIntent) =>
      store.settleWorkspaceExecutionJournalStep(workspace.id, input, companion);

    await store.writeWorkspaceExecutionJournalIntent(workspace.id, harness);
    await store.writeWorkspaceExecutionJournalIntent(workspace.id, artifact);
    const prepared = root();
    const harnessEnd = end(harness, [harnessResult], prepared);
    const artifactEnd = end(artifact, [artifactResult], prepared);
    await expect(settle(harnessEnd, harnessConsume)).resolves.toMatchObject({
      control: { outputRefs: [harnessResult] },
      span: harnessEnd.span,
    });
    const afterHarness = root();

    const { observedChild, ...strictArtifact } = artifactEnd;
    await expect(settle(strictArtifact, artifactConsume)).rejects.toMatchObject({
      commit: 'not-committed',
    });
    await expect(
      settle(
        {
          ...artifactEnd,
          observedChild: {
            ...observedChild!,
            control: { ...artifact.control, fingerprint: commandInputHash('changed') },
          },
        },
        artifactConsume
      )
    ).rejects.toMatchObject({ commit: 'not-committed' });
    await expect(
      settle(artifactEnd, {
        ...artifactConsume,
        control: { ...artifactConsume.control, inputRefs: [harnessResult] },
      })
    ).rejects.toMatchObject({ commit: 'not-committed' });
    await expect(
      settle({ ...artifactEnd, exclusionRefs: [] }, artifactConsume)
    ).rejects.toMatchObject({
      commit: 'not-committed',
    });
    expect(root()).toEqual(afterHarness);
    expect(readExecutionJournalInvocation(db, artifactEnd.ref).state).toBe('intent');
    expect(() => readExecutionJournalInvocation(db, inspected(artifactConsume))).toThrow();

    await expect(settle(artifactEnd, artifactConsume)).resolves.toMatchObject({
      control: { outputRefs: [artifactResult] },
      span: artifactEnd.span,
    });
    const acknowledgements = root();
    expect(acknowledgements.revision).toBe(prepared.revision + 4);
    const harnessAck = end(harnessConsume, [harnessResult], acknowledgements);
    const artifactAck = end(artifactConsume, [artifactResult], acknowledgements);
    await settle(artifactAck);
    // The Harness caller had already prepared this ACK before the Artifact ACK committed.
    await expect(settle(harnessAck)).resolves.toMatchObject({
      control: { outputRefs: [harnessResult] },
      span: harnessAck.span,
    });
    const settled = root();
    expect(settled).toMatchObject({
      revision: prepared.revision + 6,
      phase: 'open',
      openSteps: [],
    });
    await expect(settle(harnessAck)).rejects.toMatchObject({ commit: 'not-committed' });
    await expect(settle({ ...harnessAck, outputRefs: [artifactResult] })).rejects.toMatchObject({
      commit: 'not-committed',
    });
    expect(root()).toEqual(settled);

    const prepareWait = async (id: number) => {
      const draft = child(id, 'deliver-start', 'worker.turn.start.wait');
      const wait: ExecutionJournalIntent = {
        ...draft,
        control: { ...draft.control, operationId: null },
        carriage: { ...draft.carriage, requestId: turn.id },
      };
      const nativeCommand = child(id + 1, 'deliver-start', 'turn.start');
      const delivery: ExecutionJournalIntent = {
        ...nativeCommand,
        parentStepId: wait.stepId,
        parent: { ref: inspected(wait), deadlineUnixNano: wait.control.deadlineUnixNano },
        carriage: { ...nativeCommand.carriage, sequence: 1 },
        span: { ...nativeCommand.span, parentSpanId: wait.span.spanId },
      };
      const receiptFingerprint = harnessResult.slice('sha256:'.length);
      const ack = consume(delivery, receiptFingerprint, id + 2);
      await store.writeWorkspaceExecutionJournalIntent(workspace.id, wait);
      await store.writeWorkspaceExecutionJournalIntent(workspace.id, delivery);
      await settle(end(delivery, [receiptFingerprint], root()), ack);
      return { wait, operationId: delivery.carriage.requestId, ack, receiptFingerprint };
    };

    const originalWait = await prepareWait(7);
    const waitSnapshot = () => end(originalWait.wait, [originalWait.operationId], root());
    const missingAck = root();
    await expect(settle(waitSnapshot())).rejects.toMatchObject({ commit: 'not-committed' });
    expect(root()).toEqual(missingAck);
    await settle(end(originalWait.ack, [originalWait.receiptFingerprint], root()));

    const sibling = child(10, 'collect', 'file.export');
    await store.writeWorkspaceExecutionJournalIntent(workspace.id, sibling);
    const waitEnd = waitSnapshot();
    await settle(end(sibling, [artifactResult], root()));
    const afterSibling = root();
    await shutdownControlStoreWorkerClient();
    const { observedChild: _strict, ...strictWait } = waitEnd;
    await expect(settle(strictWait)).rejects.toMatchObject({ commit: 'not-committed' });
    await expect(
      settle({ ...waitEnd, outputRefs: [artifact.carriage.requestId] })
    ).rejects.toMatchObject({
      commit: 'not-committed',
    });
    await expect(
      settle({
        ...waitEnd,
        state: 'unknown',
        span: { ...waitEnd.span, status: { code: 'ERROR' } },
      })
    ).rejects.toMatchObject({ commit: 'not-committed' });
    expect(root()).toEqual(afterSibling);
    expect(readExecutionJournalInvocation(db, waitEnd.ref).state).toBe('intent');
    await expect(settle(waitEnd)).resolves.toMatchObject({
      control: { outputRefs: [originalWait.operationId] },
      span: waitEnd.span,
    });
    const afterWait = root();
    expect(afterWait).toMatchObject({ revision: afterSibling.revision + 1, openSteps: [] });
    await expect(settle(waitEnd)).rejects.toMatchObject({ commit: 'not-committed' });
    expect(root()).toEqual(afterWait);

    const mismatched = await prepareWait(11);
    const { observedChild: _bad, ...strictAck } = end(mismatched.ack, [artifactResult], root());
    await settle(strictAck);
    const beforeMismatch = root();
    await expect(
      settle(end(mismatched.wait, [mismatched.operationId], beforeMismatch))
    ).rejects.toMatchObject({
      commit: 'not-committed',
    });
    expect(root()).toEqual(beforeMismatch);
    expect(readExecutionJournalInvocation(db, inspected(mismatched.wait)).state).toBe('intent');
    expect(readExecutionJournalEndedStep(db, inspected(mismatched.ack)).control.outputRefs).toEqual(
      [artifactResult]
    );

    const pending = child(5, 'collect', 'file.export');
    const terminal = child(6, 'terminal-publication', 'worker.terminal-publication');
    await store.writeWorkspaceExecutionJournalIntent(workspace.id, pending);
    await store.writeWorkspaceExecutionJournalIntent(workspace.id, terminal);
    const beforeClose = root();
    const delayed = end(pending, [artifactResult], beforeClose);
    const terminalEnd = end(terminal, [], beforeClose);
    await expect(settle(terminalEnd)).rejects.toMatchObject({ commit: 'not-committed' });
    const { observedChild: _, ...strictTerminal } = terminalEnd;
    await settle({ ...strictTerminal, nextPhase: 'closing', terminalCause: 'authority-revoked' });
    const closing = root();
    await expect(settle(delayed)).rejects.toMatchObject({ commit: 'not-committed' });
    expect(root()).toEqual(closing);
    expect(readExecutionJournalInvocation(db, delayed.ref).state).toBe('intent');
  });

  async function idleCleanupFixture(options?: { readonly desiredRow?: boolean }) {
    const f = journalFixture();
    const unadmitted = journalFixture();
    let admitted = await openAdmittedTestNanoHost(f.db);
    const workspaceId = testEntityId('ws', 'idle-reservation');
    const threadId = testEntityId('th', 'idle-reservation');
    const turnId = f.execution.workId;
    const launchId = testEntityId('launch', 'idle-reservation');
    const userId = ensureLocalUser(f.db);
    const actor = { kind: 'user' as const, id: userId };
    recordWorkspaceOwnerMembership({ coreDb: f.db, workspaceId, ownerUserId: userId });
    const entry = createSchedulerAdmissionEntry(f.db, {
      queueEntryId: 'idle-reservation-queue',
      backendId: 'nanohost',
      triggerActor: actor,
      workspaceId,
      threadId,
      turnId,
      inputRef: schedulerFixtureInput(workspaceId, turnId, 'Original idle resident'),
      requestedAgentId: 'agent_worker',
    });
    const sandboxBindingRef = 'idle-sandbox-binding';
    const packageSnapshotId = 'idle-original-package';
    const attempt = await submitTestNanoHostWorkerLease(f.db, entry, sandboxBindingRef, {
      launchId,
      packageSnapshotId,
      workerControlTokenHash: 'a'.repeat(64),
      workerInferenceTokenHash: 'b'.repeat(64),
      workerCapabilityTokenHash: 'c'.repeat(64),
    });
    const { attemptId, createdAt } = attempt;
    const sandboxKey = '8'.repeat(64);
    const incarnationId = testEntityId('sbxi', 'idle-reservation');
    const sandboxId = nanoHostSandboxId(incarnationId);
    const target = readAdmittedTestNanoHost(
      f.db,
      (sqlite) => getNanoHostRuntimeTarget({ sqlite }, `test-target-${turnId}`)!
    );
    const originPhysicalEpoch = target.physicalEpoch!;
    const identity = {
      launchId,
      backendKind: 'openshell' as const,
      backendSessionId: nanoHostBackendSessionId(incarnationId, packageSnapshotId),
      deploymentId: target.deploymentId,
      packageSnapshotId,
      runtimeTargetId: target.targetId,
      stagingDirectoryRef: `fixture-staging-${attemptId}`,
      transientProviderInstanceId: null,
    };
    const nativeSetup = async (fn: (sqlite: Database.Database) => void) =>
      await mutateAdmittedTestNanoHost(f.db, fn);
    await nativeSetup((sqlite) => {
      sqlite
        .prepare(
          'UPDATE worker_backend_sessions SET backend_session_id = ?, original_placement_json = ? WHERE attempt_id = ?'
        )
        .run(
          identity.backendSessionId,
          JSON.stringify({
            schemaVersion: 1,
            dbGeneration: 1,
            sandboxId,
            incarnationId,
            attachment: { kind: 'compute-only' },
            hostId: target.identityId,
            hostStoreId: target.receiptStoreId,
            deploymentId: target.deploymentId,
            targetId: target.targetId,
            originalEpoch: originPhysicalEpoch,
          }),
          attemptId
        );
      sqlite
        .prepare(`INSERT INTO sandbox_runtime_records (
        sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
        sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest, environment_class,
        max_open_sessions, max_harnesses, max_active_turns, lifecycle_state, health_state,
        drain_state, cleanup_state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'idle-integration', ?, 'image', 'local',
        2, 2, 1, 'open', 'ready', 'draining', 'clean', ?, ?)`)
        .run(
          incarnationId,
          target.targetId,
          originPhysicalEpoch,
          sandboxBindingRef,
          sandboxKey,
          createdAt,
          createdAt
        );
      sqlite
        .prepare(`INSERT INTO harness_instance_records (
        harness_instance_id, sandbox_runtime_id, harness_binding_ref, harness_compatibility_key,
        runtime_family, adapter_id, adapter_version, protocol_version, capabilities_json,
        max_open_sessions, max_active_turns, open_session_count, active_turn_count, lifecycle_state,
        drain_state, next_sequence, operation_state, created_at, updated_at
      ) VALUES ('idle-harness', ?, 'idle-harness-binding', 'compat', 'local',
        'adapter', 'version', 1, '[]', 2, 1, 0, 0, 'open', 'draining', 1, 'idle', ?, ?)`)
        .run(incarnationId, createdAt, createdAt);
    });
    if (options?.desiredRow !== false) {
      await publishCoreJournal(f.db, {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'upsert',
          targetId: target.targetId,
          originEpochId: originPhysicalEpoch,
          object: {
            id: incarnationId,
            kind: 'sandbox',
            want: 'run',
            spec: {
              incarnationId,
              sandboxId: incarnationId,
              attemptId,
              leaseId: attemptId,
              packageSnapshotId,
              backendSessionId: incarnationId,
              originPhysicalEpoch,
              createRequestId: '1'.repeat(64),
              deleteRequestId: '2'.repeat(64),
              imageDigest: `sha256:${'a'.repeat(64)}`,
              sandboxBindingRef,
              sandboxIntegrationBindingRef: 'idle-integration',
              policyIntent: {},
              storage: {
                attachmentGeneration: 1,
                layoutDigest: `sha256:${'b'.repeat(64)}`,
                scopeDigest: `sha256:${'c'.repeat(64)}`,
                storageRef: 'wst_idle_cleanup_fixture',
                targets: [{ target: '/openkit/threads', volumeRef: 'vol_idle_cleanup_fixture' }],
              },
            },
          },
        },
      });
    }
    const closing = markSchedulerExecutionAttemptClosing(f.db, {
      attemptId,
      cause: 'turn-completed',
    });
    closeSchedulerExecutionAttemptWithFence(f.db, {
      correlation: schedulerExecutionCorrelation(closing),
      fenceRef: 'original-idle-fence',
      proof: {
        terminalHandoff: true,
        output: true,
        evidence: true,
        outsideWorkspaceCollection: true,
        integrationDrain: true,
        routesRevoked: true,
      },
    });
    const effect = (operation: 'bridge.close' | 'sandbox.delete') => {
      const effectInput = { attemptId, sandboxId };
      const requestId = (
        operation === 'sandbox.delete'
          ? createNanoHostEffectRequest(
              { ...identity, attemptId } as Parameters<typeof createNanoHostEffectRequest>[0],
              attemptId,
              operation,
              effectInput
            )
          : createNanoHostEffectRequest(identity, attemptId, operation, effectInput)
      ).requestId!;
      const draft = f.intent(operation === 'bridge.close' ? 72 : 74);
      const fingerprint = commandInputHash({
        definition: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
        requestId,
        operation,
        identity,
        attemptId,
        originPhysicalEpoch,
        sandboxBindingRef,
      });
      const intent: ExecutionJournalIntent = {
        ...draft,
        execution: {
          ...draft.execution,
          ref: { owner: { kind: 'server' }, executionId: `idle-cleanup:${requestId}` },
          definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
          workId: requestId,
          fingerprint,
          exclusionRefs: [sandboxBindingRef, originPhysicalEpoch],
        },
        stepId: `effect:${requestId}`,
        carriage: { operation, requestId, sequence: null, bindingRef: sandboxBindingRef },
        control: {
          ...draft.control,
          definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
          workId: requestId,
          fingerprint,
          kind: operation === 'bridge.close' ? 'inspect-cleanup' : 'release',
          target: {
            backendKind: 'openshell',
            targetId: target.targetId,
            allocationRef: sandboxBindingRef,
          },
          attemptId,
          operationId: requestId,
          actor,
          authorityRefs: [
            packageSnapshotId,
            sandboxBindingRef,
            sandboxBindingRef,
            originPhysicalEpoch,
          ],
          inputRefs: [
            packageSnapshotId,
            launchId,
            sandboxBindingRef,
            sandboxBindingRef,
            originPhysicalEpoch,
            commandInputHash(effectInput),
          ],
          physicalFenceRefs: [originPhysicalEpoch],
        },
      };
      const input = {
        kind: 'idle-intent' as const,
        intentJson: encodeExecutionJournalValue(intent),
        processWitness: executionJournalProcessWitness(),
        backendId: 'nanohost',
        attemptId,
        identity,
        package: {
          workspaceId,
          threadId,
          turnId,
          launchId,
          snapshotId: packageSnapshotId,
          triggerActor: actor,
        },
        originPhysicalEpoch,
        sandboxBindingRef,
        sandboxId,
      };
      return { intent, input, ref: { execution: intent.execution.ref, stepId: intent.stepId } };
    };
    const reserve = async (
      input: ReturnType<typeof effect>['input'] & {
        predecessor?: { ref: ReturnType<typeof effect>['ref']; revision: number };
      },
      available = true
    ) => publishCoreJournal(available ? f.db : unadmitted.db, input);
    const settle = async (intent: ExecutionJournalIntent, digest: string) =>
      publishCoreJournal(f.db, {
        kind: 'idle-settle',
        intentJson: encodeExecutionJournalValue(intent),
        state: 'completed',
        resultFingerprint: digest,
        processWitness: executionJournalProcessWitness(),
      });
    const native = {
      setup: nativeSetup,
      get storage() {
        return admitted.value;
      },
      reopen: async () => {
        admitted = await reopenAdmittedTestNanoHost(f.db);
      },
    };
    return {
      f,
      native,
      effect,
      reserve,
      settle,
      target,
      sandboxBindingRef,
      originPhysicalEpoch,
      incarnationId,
    };
  }

  it('reserves the exact draining Core idle scope only with admitted vacant Native placement', async () => {
    const { f, native, effect, reserve, sandboxBindingRef, originPhysicalEpoch, incarnationId } =
      await idleCleanupFixture();
    const bridge = effect('bridge.close');
    await expect(reserve(bridge.input, false)).rejects.toMatchObject({
      code: 'owner-recovery-required',
      commit: 'not-committed',
    });
    native.setup((sqlite) =>
      sqlite
        .prepare("UPDATE sandbox_runtime_records SET sandbox_binding_ref = 'different-resident'")
        .run()
    );
    await expect(reserve(bridge.input)).rejects.toThrow(
      'Core idle cleanup resident is stale or has live work.'
    );
    native.setup((sqlite) =>
      sqlite
        .prepare(
          'UPDATE sandbox_runtime_records SET sandbox_binding_ref = ?, origin_physical_epoch = ?'
        )
        .run(sandboxBindingRef, 'hepoch_019af584-0001-7abc-8123-456789abcdef')
    );
    await expect(reserve(bridge.input)).rejects.toThrow(
      'Core idle cleanup resident is stale or has live work.'
    );
    native.setup((sqlite) => {
      sqlite
        .prepare('UPDATE sandbox_runtime_records SET origin_physical_epoch = ?')
        .run(originPhysicalEpoch);
      sqlite.prepare('UPDATE harness_instance_records SET active_turn_count = 1').run();
    });
    await expect(reserve(bridge.input)).rejects.toThrow(
      'Core idle cleanup resident is stale or has live work.'
    );
    expect(
      f.db.sqlite
        .prepare('SELECT 1 FROM control_executions WHERE id=?')
        .get(bridge.ref.execution.executionId)
    ).toBeUndefined();
    native.setup((sqlite) =>
      sqlite.prepare('UPDATE harness_instance_records SET active_turn_count = 0').run()
    );

    const siblingWorkspace = testEntityId('ws', 'idle-live-sibling');
    const siblingThread = testEntityId('th', 'idle-live-sibling');
    const siblingTurn = testEntityId('tu', 'idle-live-sibling');
    const siblingSession = testEntityId('launch', 'idle-live-sibling');
    const actor = bridge.input.package.triggerActor;
    recordWorkspaceOwnerMembership({
      coreDb: f.db,
      workspaceId: siblingWorkspace,
      ownerUserId: actor.id,
    });
    const admission = createSchedulerAdmissionEntry(f.db, {
      queueEntryId: 'idle-live-sibling-queue',
      backendId: bridge.input.backendId,
      triggerActor: actor,
      workspaceId: siblingWorkspace,
      threadId: siblingThread,
      turnId: siblingTurn,
      inputRef: schedulerFixtureInput(siblingWorkspace, siblingTurn, 'Live sibling'),
      requestedAgentId: 'agent_worker',
    });
    const sibling = createSchedulerExecutionAttempt(f.db, {
      entry: admission,
      preparationInput: {},
    });
    bindSchedulerExecutionAttemptSession(f.db, {
      attemptId: sibling.attemptId,
      launchId: siblingSession,
    });
    const prepared = finalizeSchedulerExecutionAttemptInput(f.db, {
      attemptId: sibling.attemptId,
      inputRef: 'sibling-package',
      bindingRef: 'sibling-attempt-binding',
    });
    native.setup((sqlite) =>
      recordWorkerBackendSessionMaterializing(
        f.db,
        {
          backendLineage: { kind: 'reference', imageRef: 'registry.example/worker' },
          backendVersion: '1.0.0',
          sandboxBindingRef: 'sibling-attempt-binding',
          lineage: { workspaceId: siblingWorkspace, threadId: siblingThread, turnId: siblingTurn },
          identity: {
            ...bridge.input.identity,
            launchId: siblingSession,
            packageSnapshotId: 'sibling-package',
            backendSessionId: nanoHostBackendSessionId(incarnationId, 'sibling-package'),
            stagingDirectoryRef: 'sibling-staging',
          },
        },
        { attempt: prepared, owner: { sqlite } }
      )
    );
    await expect(reserve(bridge.input)).rejects.toThrow(
      'Core idle cleanup resident is stale or has live work.'
    );
    native.setup((sqlite) =>
      sqlite
        .prepare('UPDATE worker_backend_sessions SET backend_session_id=? WHERE attempt_id=?')
        .run(
          nanoHostBackendSessionId(testEntityId('sbxi', 'other-idle-resident'), 'sibling-package'),
          sibling.attemptId
        )
    );

    await reserve(bridge.input);
    const root = readExecutionJournalRoot(f.db, bridge.ref.execution);
    expect(root).toMatchObject({
      phase: 'open',
      exclusionRefs: [sandboxBindingRef, originPhysicalEpoch],
      openSteps: [bridge.ref],
    });
    expect(readExecutionJournalInvocation(f.db, bridge.ref)).toMatchObject({
      state: 'intent',
      carriage: bridge.intent.carriage,
    });
  });

  it('idle cleanup with no desired row leaves zero intent steps', async () => {
    const { f, effect, reserve } = await idleCleanupFixture({ desiredRow: false });
    const bridge = effect('bridge.close');
    const executionId = bridge.ref.execution.executionId;
    const steps = () =>
      f.db.sqlite
        .prepare('SELECT state FROM control_execution_steps WHERE execution_id = ?')
        .pluck()
        .all(executionId);
    expect(steps()).toEqual([]);
    try {
      await reserve(bridge.input);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        'Core idle cleanup has no durable Host desired Sandbox object to withdraw.'
      );
      expect(steps()).toEqual([]);
      return;
    }
    expect(steps()).toEqual([]);
  });

  it('recovers an idle ACK result-only and admits delete only after the exact consumed bridge result', async () => {
    const { f, native, effect, reserve, settle } = await idleCleanupFixture();
    const bridge = effect('bridge.close');
    const deletion = effect('sandbox.delete');
    await reserve(bridge.input);
    await expect(reserve(bridge.input)).rejects.toThrow(
      expect.objectContaining({ reasonCode: 'idle_cleanup_result_only' })
    );
    const advance = vi.fn<
      ConstructorParameters<typeof ExecutionReconciler>[0]['advanceIdleCleanup']
    >(async () => {});
    const reconciler = new ExecutionReconciler({
      coreDb: f.db,
      nanoHost: native.storage.owner.readSnapshot,
      advanceIdleCleanup: advance,
    });
    await reconciler.runOnce();
    expect(advance).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: 'result-only',
        candidate: expect.objectContaining({ ref: bridge.ref }),
      })
    );
    const revision = () => readExecutionJournalRoot(f.db, bridge.ref.execution).revision;
    const pending = { ref: bridge.ref, revision: revision() };
    await expect(reserve({ ...deletion.input, predecessor: pending })).rejects.toThrow(
      'Idle cleanup predecessor changed before delete admission.'
    );
    const result = commandInputHash({
      requestId: bridge.intent.carriage.requestId,
      disposition: 'accepted',
    });
    await settle(bridge.intent, result);
    const consumed = { ref: bridge.ref, revision: revision() };
    advance.mockClear();
    await reconciler.runOnce();
    expect(advance).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: 'delete', candidate: consumed })
    );
    const consumeRow = f.db.sqlite
      .prepare('SELECT * FROM control_execution_steps WHERE execution_id=? AND step_id=?')
      .get(bridge.ref.execution.executionId, `${bridge.ref.stepId}:consume`) as Record<
      string,
      unknown
    >;
    f.db.sqlite
      .prepare('DELETE FROM control_execution_steps WHERE execution_id=? AND step_id=?')
      .run(bridge.ref.execution.executionId, `${bridge.ref.stepId}:consume`);
    try {
      await expect(reserve({ ...deletion.input, predecessor: consumed })).rejects.toThrow(
        'Idle cleanup predecessor changed before delete admission.'
      );
    } finally {
      const cols = Object.keys(consumeRow);
      f.db.sqlite
        .prepare(
          `INSERT INTO control_execution_steps (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
        )
        .run(...cols.map((col) => consumeRow[col]));
    }
    await expect(reserve(deletion.input)).rejects.toThrow(
      'Idle cleanup predecessor changed before delete admission.'
    );
    await expect(reserve({ ...deletion.input, predecessor: pending })).rejects.toThrow(
      'Idle cleanup predecessor changed before delete admission.'
    );
    await expect(
      reserve({
        ...deletion.input,
        predecessor: {
          ...consumed,
          ref: { ...bridge.ref, stepId: `${bridge.ref.stepId}:consume` },
        },
      })
    ).rejects.toThrow('Idle cleanup predecessor changed before delete admission.');
    f.reopen();
    await native.reopen();
    await settle(bridge.intent, result);
    expect(revision()).toBe(consumed.revision);
    await reserve({ ...deletion.input, predecessor: consumed });
    expect(readExecutionJournalInvocation(f.db, deletion.ref)).toMatchObject({
      state: 'intent',
      carriage: deletion.intent.carriage,
    });
    await expect(reserve({ ...deletion.input, predecessor: consumed })).rejects.toThrow(
      expect.objectContaining({ reasonCode: 'idle_cleanup_result_only' })
    );
    expect(revision()).toBe(consumed.revision);
  });

  function schedulerGrantFixture(
    createdAt?: string,
    { f = journalFixture(), key = 'original-grant', exclusionRefs = f.execution.exclusionRefs } = {}
  ) {
    const workspaceId = testEntityId('ws', key);
    const turnId = key === 'original-grant' ? f.execution.workId : testEntityId('tu', key);
    const userId = ensureLocalUser(f.db);
    const actor = { kind: 'user' as const, id: userId };
    recordWorkspaceOwnerMembership({ coreDb: f.db, workspaceId, ownerUserId: userId });
    const entry = createSchedulerAdmissionEntry(f.db, {
      queueEntryId: `${key}-queue`,
      backendId: 'nanohost',
      triggerActor: actor,
      workspaceId,
      threadId: testEntityId('th', key),
      turnId,
      inputRef: schedulerFixtureInput(workspaceId, turnId, 'Original preparation grant'),
      requestedAgentId: 'agent_worker',
    });
    const attempt = createSchedulerExecutionAttempt(f.db, {
      entry,
      preparationInput: {},
      ...(createdAt === undefined ? {} : { now: () => createdAt }),
    });
    const operationId = key === 'original-grant' ? 'original-preparation-grant' : `${key}-submit`;
    const draft = f.intent();
    const execution = {
      ...draft.execution,
      ref: { owner: { kind: 'server' as const }, executionId: attempt.attemptId },
      definitionVersion: CORE_SCHEDULER_EXECUTION_DEFINITION,
      fingerprint: entry.inputHash,
      workId: turnId,
      exclusionRefs,
    };
    const proposal: ExecutionJournalIntent = {
      ...draft,
      execution,
      control: {
        ...draft.control,
        kind: 'admit',
        workId: turnId,
        actor,
        definitionVersion: execution.definitionVersion,
        attemptId: attempt.attemptId,
        operationId,
        invocationId: operationId,
      },
    };
    const reserve = (
      qualified: boolean,
      generation = 'original-generation',
      originalProposal = proposal,
      options: { submission?: boolean; now?: () => string } = {}
    ) =>
      f.db.sqlite.transaction(() =>
        recordSchedulerExecutionGrantInDb(
          f.db,
          {
            ...options,
            proposal: originalProposal,
            attemptId: attempt.attemptId,
            operationId: originalProposal.control.operationId!,
            generation,
          },
          () => qualified
        )
      )();
    const next = (id: string, scopes = execution.exclusionRefs): ExecutionJournalIntent => ({
      ...proposal,
      stepId: id,
      execution: { ...execution, exclusionRefs: scopes },
      control: { ...proposal.control, invocationId: id, operationId: id, deadlineUnixNano: null },
    });
    return { f, attempt, execution, operationId, proposal, reserve, next };
  }

  it('projects only the exact live NanoHost materialization preparation', async () => {
    const startedAt = '2026-11-20T08:00:00.000Z';
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => vi.useRealTimers());
    vi.setSystemTime(new Date(startedAt));
    const { f, attempt } = schedulerGrantFixture(startedAt);
    const admission = requireSchedulerExecutionAttemptAdmissionContext(f.db, attempt.attemptId);
    const launchId = testEntityId('launch', 'materialization-claim');
    const inputRef = 'original-materialization-package';
    const bindingRef = 'original-materialization-binding';
    const native = openNanoHostTestOwner();
    const target = {
      targetId: 'materialization-target',
      identityId: 'materialization-identity',
      deploymentId: readDataRootLayoutMarker(f.root).deploymentId,
      connectionGeneration: 1,
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
    };
    const { connectionGeneration: _generation, physicalEpoch: _epoch, ...targetIdentity } = target;
    await native.transition({ ...targetIdentity, kind: 'allocate', observedAt: startedAt });
    await native.transition({
      ...target,
      kind: 'ready',
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      observedAt: startedAt,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
    });
    const readSelectedInput = vi.fn(() => true);
    const input = ControlNanoHostMaterializationPreparationInputSchema.parse({
      attemptId: attempt.attemptId,
      queueEntryId: attempt.queueEntryId,
      admissionHash: admission.inputHash,
      selectedInput: admission.inputRef,
      workspaceId: attempt.workspaceId,
      threadId: attempt.threadId,
      turnId: attempt.turnId,
      launchId,
      inputRef,
      bindingRef,
      target,
    });
    const read = (command = input) =>
      f.db.sqlite.transaction(() =>
        requireCoreNanoHostMaterializationPreparation(f.db, command, {
          nanoHost: {
            readTarget(targetId: string) {
              return {
                state: 'ready' as const,
                value: getNanoHostRuntimeTarget({ sqlite: native.sqlite }, targetId),
              };
            },
          },
          readSelectedInput,
        })
      )();
    expect(() => read()).toThrow('Native materialization has no exact original Core claim.');
    bindSchedulerExecutionAttemptSession(f.db, { attemptId: attempt.attemptId, launchId });
    finalizeSchedulerExecutionAttemptInput(f.db, {
      attemptId: attempt.attemptId,
      inputRef,
      bindingRef,
    });
    expect(read()).toMatchObject({
      attempt: { attemptId: attempt.attemptId, phase: 'open', deadline: null },
      preparationOperation: null,
      startupDeadline: '2026-11-20T08:25:00.000Z',
      target,
    });
    expect(readSelectedInput).toHaveBeenCalledWith(admission);
    readSelectedInput.mockReturnValue(false);
    expect(() => read()).toThrow('Native materialization has no exact selected Workspace input.');
    readSelectedInput.mockReturnValue(true);
    expect(() => read({ ...input, admissionHash: `sha256:${'e'.repeat(64)}` })).toThrow(
      'Native materialization has no exact original Core claim.'
    );
    expect(() =>
      read({ ...input, selectedInput: { ...input.selectedInput, digest: 'f'.repeat(64) } })
    ).toThrow('Native materialization has no exact original Core claim.');
    expect(() => read({ ...input, target: { ...target, connectionGeneration: 2 } })).toThrow(
      'Native materialization has no exact Native placement.'
    );

    vi.setSystemTime(new Date('2026-11-20T08:00:01.000Z'));
    const operationId = 'image:first';
    const pending = recordSchedulerExecutionOperation(f.db, {
      attemptId: attempt.attemptId,
      operationId,
    });
    expect(() => read()).toThrow(
      'Native materialization has no acknowledged preparation operation.'
    );
    vi.setSystemTime(new Date('2026-11-20T08:00:02.000Z'));
    const accepted = acceptSchedulerExecutionObservation(f.db, {
      ...schedulerExecutionCorrelation(pending),
      disposition: 'accepted',
      execution: 'pending',
      outcomeRef: null,
      fenceRef: null,
    });
    f.reopen();
    expect(read()).toMatchObject({ attempt: accepted, preparationOperation: operationId, target });
    expect(() => read({ ...input, observedAt: '2026-11-20T08:25:00.000Z' })).toThrow(
      'Native materialization has no original startup allowance.'
    );
    expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId)).toEqual(accepted);
    vi.setSystemTime(new Date('2026-11-20T08:00:03.000Z'));
    recordSchedulerExecutionOperation(f.db, {
      attemptId: attempt.attemptId,
      operationId: 'later-submission',
      submission: true,
    });
    expect(() => read()).toThrow('Native materialization has no exact original Core claim.');
  });

  it('closes only the original failed start with positive retained no-effect proof', () => {
    const { f, attempt } = schedulerGrantFixture();
    const native = openNanoHostTestOwner();
    const launchId = testEntityId('launch', 'failed-start-claim');
    bindSchedulerExecutionAttemptSession(f.db, { attemptId: attempt.attemptId, launchId });
    const original = requireSchedulerExecutionAttempt(f.db, attempt.attemptId);
    const input = {
      attemptId: original.attemptId,
      queueEntryId: original.queueEntryId,
      inputRef: original.inputRef,
      bindingRef: original.bindingRef,
      launchId,
    };
    const close = (readNative: boolean) =>
      f.db.sqlite
        .transaction(() =>
          closeNanoHostFailedStartInDb(f.db, input, (closed) =>
            hasNanoHostAttemptPreEffectProof(
              f.db,
              closed.attemptId,
              readNative ? native : undefined
            )
          )
        )
        .immediate();
    expect(() => close(false)).toThrow('Failed-start closure has no positive peer proof.');
    expect(requireSchedulerExecutionAttempt(f.db, original.attemptId)).toEqual(original);
    const closed = close(true);
    expect(closed).toMatchObject({
      phase: 'closed',
      disposition: 'not_accepted',
      terminalCause: 'turn-start-failed',
      operationId: null,
      deadline: null,
    });
    f.reopen();
    expect(close(true)).toEqual(closed);
    const turnId = testEntityId('tu', 'failed-start-successor');
    const next = createSchedulerAdmissionEntry(f.db, {
      backendId: 'nanohost',
      queueEntryId: 'failed-start-successor-queue',
      workspaceId: original.workspaceId,
      threadId: original.threadId,
      turnId,
      inputRef: schedulerFixtureInput(original.workspaceId, turnId, 'Successor request'),
      triggerActor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
      requestedAgentId: 'agent_worker',
    });
    const successor = createSchedulerExecutionAttempt(f.db, { entry: next, preparationInput: {} });
    bindSchedulerExecutionAttemptSession(f.db, { attemptId: successor.attemptId, launchId });
    expect(() => close(true)).toThrow('Failed-start closure has competing execution authority.');
    expect(requireSchedulerExecutionAttempt(f.db, successor.attemptId).phase).toBe('open');
  });

  it('keeps the scheduler scope held after a fenced logical close', () => {
    const { f, attempt, proposal: draft, reserve } = schedulerGrantFixture();
    const launchId = testEntityId('launch', 'orphan-audit');
    const inputRef = 'original-orphan-package';
    const bindingRef = 'original-orphan-binding';
    bindSchedulerExecutionAttemptSession(f.db, { attemptId: attempt.attemptId, launchId });
    finalizeSchedulerExecutionAttemptInput(f.db, {
      attemptId: attempt.attemptId,
      inputRef,
      bindingRef,
    });
    const operationId = commandInputHash({
      attemptId: attempt.attemptId,
      inputRef,
      operation: 'submit',
    });
    const scope = `workspace:${attempt.workspaceId}`;
    const proposal = {
      ...draft,
      execution: { ...draft.execution, exclusionRefs: [scope] },
      carriage: { operation: 'submit', requestId: operationId, sequence: null, bindingRef },
      control: { ...draft.control, operationId, invocationId: operationId, inputRefs: [inputRef] },
    };
    reserve(true, '1', proposal, { submission: true });
    const closing = markSchedulerExecutionAttemptClosing(f.db, {
      attemptId: attempt.attemptId,
      cause: 'turn-failed',
    });
    closeSchedulerExecutionAttemptWithFence(f.db, {
      correlation: schedulerExecutionCorrelation(closing),
      fenceRef: 'original-orphan-fence',
      proof: {
        terminalHandoff: true,
        output: true,
        evidence: true,
        outsideWorkspaceCollection: true,
        integrationDrain: true,
        routesRevoked: true,
      },
    });
    expect(kernelSchedulerScopeIsHeld(f.db, [scope])).toBe(true);
  });

  it('decides the original operation and retained grant atomically and inspects lost acknowledgement', () => {
    const { f, attempt, execution, operationId, proposal, reserve } = schedulerGrantFixture();
    expect(() => reserve(false)).toThrow('The original execution grant is unavailable.');
    expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId).operationId).toBeNull();
    expect(readKernelSchedulerGrantInDb(f.db, execution.ref, operationId)).toBeNull();
    const first = reserve(true);
    expect(first).toMatchObject({
      state: 'admitted-now',
      grant: {
        operationId,
        deadline: null,
        preparationStep: { execution: execution.ref, stepId: proposal.stepId },
      },
    });
    expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId)).toMatchObject({
      operationId,
      disposition: 'unknown',
    });
    f.reopen();
    expect(reserve(false)).toEqual({ state: 'inspect-original', grant: first.grant });
    expect(() => reserve(true, 'successor-generation')).toThrow(
      'Execution grant conflicts with its original operation.'
    );
    expect(() =>
      reserve(true, 'original-generation', { ...proposal, stepId: 'substituted-step' })
    ).toThrow('Execution grant conflicts with its original operation.');
    expect(() =>
      reserve(true, 'original-generation', {
        ...proposal,
        carriage: { ...proposal.carriage, operation: 'different-preparation' },
      })
    ).toThrow('Execution grant conflicts with its original operation.');
    expect(() =>
      reserve(true, 'original-generation', {
        ...proposal,
        execution: { ...execution, fingerprint: 'substituted-work' },
      })
    ).toThrow('Execution grant conflicts with the admitted work.');
  });

  it('charges one placement and realizes one start across competing admission and replay', async () => {
    const f = journalFixture();
    const slot = 'host-slot:gate3-fixture';
    const contender = (key: string) => {
      const grant = schedulerGrantFixture(undefined, { f, key, exclusionRefs: [slot] });
      const { attemptId } = grant.attempt;
      const launchId = testEntityId('launch', key);
      const session = { sandboxIncarnationId: testEntityId('sbxi', key), connectionGeneration: 1 };
      bindSchedulerExecutionAttemptSession(f.db, { attemptId, launchId });
      finalizeSchedulerExecutionAttemptInput(f.db, {
        attemptId,
        inputRef: `${key}-input`,
        bindingRef: session.sandboxIncarnationId,
      });
      const worker = {
        workerId: testEntityId('wkr', key),
        adapterId: 'codex',
        launchId,
        workSlotRef: `${key}-work-slot`,
        resume: null,
      };
      return { ...grant, session, worker, shim: new FakeWorkerShim(session.sandboxIncarnationId) };
    };
    const first = contender('gate3-first');
    const second = contender('gate3-second');
    const deliverStart = (
      { shim, session, worker }: typeof first,
      revision: number,
      beforeReply?: () => Promise<void>
    ) =>
      shim.poll(session, async () => {
        if (beforeReply) await beforeReply();
        return {
          session,
          revision,
          workers: [{ state: 'run', worker }],
          inputs: [],
          steers: [],
          interrupts: [],
          acknowledgedOperations: [],
        };
      });
    const admit = async (candidate: typeof first, beforeReply?: () => Promise<void>) => {
      const decision = candidate.reserve(true, 'gate3-generation', candidate.proposal, {
        submission: true,
      });
      if (decision.state === 'admitted-now') {
        expect(decision.grant.bindingRef).toBe(candidate.session.sandboxIncarnationId);
        expect(await deliverStart(candidate, 1, beforeReply)).toBe('applied');
      }
      return decision;
    };

    const startedDelivery = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const firstAdmission = admit(first, async () => {
      startedDelivery.resolve();
      await reply.promise;
    });
    try {
      expect(await Promise.race([firstAdmission, startedDelivery.promise])).toBeUndefined();
      expect(readExecutionJournalRoot(f.db, first.execution.ref).exclusionRefs).toEqual([slot]);
      expect(first.shim.started).toEqual([]);
      const [competing, replay] = await Promise.allSettled([admit(second), admit(first)]);
      expect(competing).toEqual({
        status: 'rejected',
        reason: expect.any(ExecutionAttemptRefusal),
      });
      expect(replay).toEqual({
        status: 'fulfilled',
        value: {
          state: 'inspect-original',
          grant: readKernelSchedulerGrantInDb(f.db, first.execution.ref, first.operationId),
        },
      });
      expect(first.shim.started).toEqual([]);
    } finally {
      reply.resolve();
      await firstAdmission.catch(() => undefined);
    }

    const winner = await firstAdmission;
    expect(winner.state).toBe('admitted-now');
    expect(await deliverStart(first, 2)).toBe('applied');
    expect(first.shim.started).toEqual([first.worker.workerId]);
    expect(second.shim.started).toEqual([]);
    f.reopen();
    expect(readExecutionJournalRoot(f.db, first.execution.ref).exclusionRefs).toEqual([slot]);
    expect(kernelSchedulerScopeIsHeld(f.db, [slot], first.attempt.attemptId)).toBe(false);
    expect(readKernelSchedulerGrantInDb(f.db, first.execution.ref, first.operationId)).toEqual(
      winner.grant
    );
    expect(readKernelSchedulerGrantInDb(f.db, second.execution.ref, second.operationId)).toBeNull();
    expect(requireSchedulerExecutionAttempt(f.db, second.attempt.attemptId).operationId).toBeNull();
  });

  it('refuses new grants after the attempt preparation budget or proposed step deadline expires', () => {
    const stale = schedulerGrantFixture(
      new Date(Date.now() - EXECUTION_ATTEMPT_BUDGET_MS - 1_000).toISOString()
    );
    expect(() => stale.reserve(true)).toThrow(
      'Original execution clock is unavailable or expired.'
    );
    expect(
      requireSchedulerExecutionAttempt(stale.f.db, stale.attempt.attemptId).operationId
    ).toBeNull();
    const live = schedulerGrantFixture();
    expect(() =>
      live.reserve(true, 'original-generation', {
        ...live.proposal,
        control: { ...live.proposal.control, deadlineUnixNano: 1n },
      })
    ).toThrow('Original execution clock is unavailable or expired.');
    expect(live.reserve(true).state).toBe('admitted-now');
  });

  it('does not renew the original submission clock and still inspects its expired grant', () => {
    const { f, attempt, proposal: draft, reserve, next } = schedulerGrantFixture();
    const inputRef = 'immutable-package';
    const bindingRef = 'original-binding';
    const operationId = commandInputHash({
      attemptId: attempt.attemptId,
      inputRef,
      operation: 'submit',
    });
    bindSchedulerExecutionAttemptSession(f.db, {
      attemptId: attempt.attemptId,
      launchId: testEntityId('launch', 'original-submission'),
    });
    finalizeSchedulerExecutionAttemptInput(f.db, {
      attemptId: attempt.attemptId,
      inputRef,
      bindingRef,
    });
    const proposal: ExecutionJournalIntent = {
      ...draft,
      carriage: { operation: 'submit', requestId: operationId, sequence: null, bindingRef },
      control: { ...draft.control, operationId, invocationId: operationId, inputRefs: [inputRef] },
    };
    const first = reserve(true, 'original-generation', proposal, { submission: true });
    expect(first.state).toBe('admitted-now');
    expect(
      acceptSchedulerExecutionObservation(f.db, {
        ...first.grant,
        disposition: 'accepted',
        execution: 'running',
        outcomeRef: null,
        fenceRef: null,
      })?.disposition
    ).toBe('accepted');
    const monotonic = process.hrtime.bigint();
    const elapsed = vi
      .spyOn(process.hrtime, 'bigint')
      .mockReturnValue(monotonic + BigInt(EXECUTION_ATTEMPT_BUDGET_MS + 1_000) * 1_000_000n);
    try {
      expect(() => reserve(true, 'original-generation', next('late-within-wall-clock'))).toThrow(
        'Original execution clock is unavailable or expired.'
      );
    } finally {
      elapsed.mockRestore();
    }
    const later = () => new Date(Date.parse(first.grant.deadline!) + 1).toISOString();
    f.reopen();
    expect(
      reserve(false, 'original-generation', proposal, { submission: true, now: later })
    ).toEqual({ state: 'inspect-original', grant: first.grant });
    expect(readRetainedNanoHostSubmission(f.db, attempt.attemptId)?.lease.grant).toEqual(
      first.grant
    );
    expect(() =>
      reserve(true, 'successor-generation', proposal, { submission: true, now: later })
    ).toThrow('Execution grant conflicts with its original operation.');
    expect(() =>
      reserve(true, 'original-generation', next('late-operation'), { now: later })
    ).toThrow('Original execution clock is unavailable or expired.');
    expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId).operationId).toBe(
      first.grant.operationId
    );
  });

  it('does not commit an applied receipt after the native attempt rejects a contradictory observation', () => {
    const { f, attempt, proposal, reserve } = schedulerGrantFixture();
    const { grant } = reserve(true);
    const observe = (disposition: 'accepted' | 'not_accepted') => {
      const proof = {
        kind: 'submission' as const,
        disposition,
        evidence: {
          backendId: grant.backendId,
          ref: `event-${disposition}`,
          digest: 'a'.repeat(64),
        },
      };
      const occurrence = {
        deploymentId: 'fixture',
        sourceOwner: grant.backendId,
        verb: 'apply-execution-proof' as const,
        occurrenceKey: disposition,
      };
      const intent = {
        ...occurrence,
        target: grant,
        requestId: storageRequestId(occurrence),
        expectedGeneration: grant.generation,
        inputDigest: sha256CanonicalJson(proof),
      };
      const result = f.db.sqlite.transaction(() =>
        commitKernelExecutionEvidenceInDb(
          f.db,
          { ...proposal, control: { ...proposal.control, kind: 'observe' } },
          { version: 1, kind: 'submission', intent, proof },
          true,
          () => true,
          (observation) =>
            acceptSchedulerExecutionObservation(f.db, {
              ...grant,
              disposition: observation.proof.disposition,
              execution: 'unknown',
              outcomeRef: null,
              fenceRef: null,
            }) !== null
        )
      )();
      return { result, intent };
    };
    expect(observe('accepted').result.state).toBe('settled');
    const rejected = observe('not_accepted');
    expect(rejected.result.state).toBe('unknown');
    f.reopen();
    expect(inspectKernelProofReceipt(f.db, rejected.intent, true).state).toBe('absent');
    expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId).disposition).toBe('accepted');
  });

  it('retains newly verified scopes and blocks another attempt from binding their session', () => {
    const { f, attempt, execution, proposal, reserve, next } = schedulerGrantFixture();
    const { grant } = reserve(true);
    expect(
      acceptSchedulerExecutionObservation(f.db, {
        ...grant,
        disposition: 'accepted',
        execution: 'running',
        outcomeRef: null,
        fenceRef: null,
      })?.disposition
    ).toBe('accepted');
    const volume = 'volume:resolved-at-placement';
    const nextGrant = reserve(true, 'original-generation', next('new-writer', [volume]));
    expect(nextGrant.state).toBe('admitted-now');
    f.reopen();
    expect(readExecutionJournalRoot(f.db, execution.ref).exclusionRefs).toEqual([
      ...execution.exclusionRefs,
      volume,
    ]);

    const session = testEntityId('launch', 'retained-session');
    const formerAttempt = testEntityId('attempt', 'previous-session-writer');
    const previousExecution = {
      ...execution,
      ref: { ...execution.ref, executionId: formerAttempt },
      workId: testEntityId('tu', 'previous-session-writer'),
      exclusionRefs: [`session:${session}`],
    };
    const previous = {
      ...proposal,
      execution: previousExecution,
      control: {
        ...proposal.control,
        invocationId: 'previous-allocation',
        operationId: 'previous-allocation',
        workId: previousExecution.workId,
        attemptId: formerAttempt,
      },
    };
    expect(
      f.db.sqlite.transaction(() =>
        admitKernelSchedulerGrantInDb(
          f.db,
          previous,
          {
            ...grant,
            execution: previousExecution.ref,
            attemptId: formerAttempt,
            turnId: previousExecution.workId,
            operationId: 'previous-allocation',
            deadline: null,
            preparationStep: { execution: previousExecution.ref, stepId: previous.stepId },
          },
          () => true
        )
      )().state
    ).toBe('settled');
    f.reopen();
    expect(() =>
      bindSchedulerExecutionAttemptSession(f.db, {
        attemptId: attempt.attemptId,
        launchId: session,
      })
    ).toThrow('Selected AgentSession has an unresolved writer.');
    expect(requireSchedulerExecutionAttempt(f.db, attempt.attemptId).launchId).toBeNull();
  });

  it('uses independent original input obligations for equal bytes and reopens their linked proofs', () => {
    const fixture = journalFixture();
    const execution: ExecutionJournalAdmission = {
      ...fixture.execution,
      definitionVersion: CORE_SCHEDULER_EXECUTION_DEFINITION,
    };
    const attemptId = testEntityId('attempt', 'equal-input-attempt');
    const step = (
      id: number,
      kind: ExecutionJournalIntent['control']['kind']
    ): ExecutionJournalIntent => {
      const base = fixture.intent(id);
      return {
        ...base,
        execution,
        control: {
          ...base.control,
          kind,
          definitionVersion: execution.definitionVersion,
          attemptId,
          operationId: 'original-operation',
        },
      };
    };
    const selected: SelectedExecutionInput = {
      input: {
        owner: { kind: 'workspace', workspaceId: testEntityId('ws', 'input-owner') },
        inputId: 'first-input',
        digest: 'a'.repeat(64),
      },
      order: 0,
      originalInvocationId: 'workspace-first-input',
      grant: {
        execution: execution.ref,
        attemptId,
        backendId: 'nanohost',
        bindingRef: 'original-binding',
        inputRef: 'original-package',
        operationId: 'original-operation',
        turnId: execution.workId,
        generation: 'original-generation',
        deadline: '2026-11-21T10:00:00.000Z',
      },
    };
    const proposal = step(1, 'admit');
    const grantProposal = {
      ...proposal,
      control: { ...proposal.control, invocationId: selected.grant.operationId },
    };
    const retainGrant = (grant: ExecutionGrant, current = true) =>
      fixture.db.sqlite.transaction(() =>
        admitKernelSchedulerGrantInDb(fixture.db, grantProposal, grant, () => current)
      )();
    expect(retainGrant(selected.grant, false)).toEqual({ state: 'unknown' });
    expect(() =>
      fixture.db.sqlite.transaction(() =>
        writeExecutionJournalIntent(fixture.db, {
          ...grantProposal,
          carriage: {
            ...grantProposal.carriage,
            kernelGrant: {
              version: 1,
              grant: selected.grant,
              requestDigest: 'a'.repeat(64),
              submission: false,
            },
          },
        })
      )()
    ).toThrow('requires its verifying native writer');
    expect(retainGrant(selected.grant)).toEqual({ state: 'settled', receipt: selected.grant });
    fixture.reopen();
    expect(
      readKernelSchedulerGrantInDb(fixture.db, execution.ref, selected.grant.operationId)
    ).toEqual(selected.grant);
    expect(retainGrant({ ...selected.grant, generation: 'successor-generation' })).toEqual({
      state: 'conflict',
    });
    expect(retainGrant(selected.grant, false)).toEqual({
      state: 'settled',
      receipt: selected.grant,
    });
    const sibling: SelectedExecutionInput = {
      ...selected,
      input: { ...selected.input, inputId: 'second-input' },
      order: 1,
      originalInvocationId: 'workspace-second-input',
    };
    const admit = (id: number, input: SelectedExecutionInput, authorized = true) =>
      fixture.db.sqlite.transaction(() =>
        admitKernelInputInDb(fixture.db, step(id, 'admit'), input, () => authorized)
      )();
    expect(admit(2, selected, false)).toEqual({ state: 'unknown' });
    const first = admit(2, selected);
    const second = admit(3, sibling);
    if (first.state !== 'settled' || second.state !== 'settled')
      throw new Error('Input fixture did not commit.');
    expect(first.receipt).not.toEqual(second.receipt);
    expect(admit(2, selected)).toEqual(first);
    expect(admit(2, { ...selected, input: { ...selected.input, digest: 'b'.repeat(64) } })).toEqual(
      { state: 'conflict' }
    );

    const evidence = {
      backendId: 'nanohost',
      ref: 'original-receiver-observation',
      digest: 'a'.repeat(64),
    };
    const consumed: ExecutionInputProof = {
      kind: 'intake',
      finding: 'consumed',
      obligation: first.receipt,
      selected,
      boundary: 'receiver-read-back',
      evidence,
    };
    const occurrence = {
      deploymentId: 'fixture-deployment',
      sourceOwner: 'nanohost',
      verb: 'apply-execution-proof',
      occurrenceKey: 'original-receiver-proof',
    } as const;
    const intentFor = (
      proof: ExecutionInputProof,
      occurrenceKey: string = occurrence.occurrenceKey
    ): ExecutionProofIntent => {
      const key = { ...occurrence, occurrenceKey };
      return {
        ...key,
        requestId: storageRequestId(key),
        target: proof.selected.grant,
        expectedGeneration: proof.selected.grant.generation,
        inputDigest: sha256CanonicalJson(proof),
      };
    };
    const settle = (id: number, intent: ExecutionProofIntent, proof: ExecutionInputProof) =>
      fixture.db.sqlite.transaction(() =>
        commitKernelInputProofInDb(
          fixture.db,
          {
            ...step(id, 'observe'),
            inspectedStep: proof.obligation,
            span: {
              ...step(id, 'observe').span,
              links: [
                {
                  traceId: execution.span.traceId,
                  spanId: step(proof.obligation.stepId === first.receipt.stepId ? 2 : 3, 'admit')
                    .span.spanId,
                  flags: 0,
                  attributes: [],
                  droppedAttributesCount: 0,
                },
              ],
            },
          },
          intent,
          proof,
          true,
          () => true
        )
      )();

    const submission = { kind: 'submission', disposition: 'unknown', evidence: null } as const;
    const submissionKey = { ...occurrence, occurrenceKey: 'withheld-create-reply' };
    const submissionIntent = {
      ...submissionKey,
      requestId: storageRequestId(submissionKey),
      target: selected.grant,
      expectedGeneration: selected.grant.generation,
      inputDigest: sha256CanonicalJson(submission),
    };
    const applySubmission = vi.fn(() => true);
    const admitObservation = () =>
      fixture.db.sqlite.transaction(() =>
        commitKernelExecutionEvidenceInDb(
          fixture.db,
          step(8, 'observe'),
          {
            version: 1,
            kind: 'submission',
            intent: submissionIntent,
            proof: submission,
          },
          true,
          () => true,
          applySubmission
        )
      )();
    const observed = admitObservation();
    expect(observed.state).toBe('settled');
    expect(admitObservation()).toEqual(observed);
    expect(applySubmission).toHaveBeenCalledTimes(1);
    expect(inspectKernelProofReceipt(fixture.db, submissionIntent, false)).toEqual(observed);

    const misdirected = { ...consumed, selected: sibling };
    expect(settle(4, intentFor(misdirected), misdirected)).toEqual({ state: 'conflict' });
    const stale = {
      ...consumed,
      selected: { ...selected, grant: { ...selected.grant, generation: 'successor' } },
    };
    expect(settle(4, intentFor(stale), stale)).toEqual({ state: 'conflict' });
    const intent = intentFor(consumed);
    expect(
      settle(
        4,
        { ...intent, target: { ...intent.target, deadline: '2026-11-21T12:00:00.000Z' } },
        consumed
      )
    ).toEqual({ state: 'conflict' });
    const receipt = settle(4, intent, consumed);
    expect(receipt.state).toBe('settled');
    const changedProof = { ...consumed, evidence: { ...evidence, digest: 'c'.repeat(64) } };
    expect(settle(4, intentFor(changedProof), changedProof)).toEqual({ state: 'conflict' });

    const unknown: ExecutionInputProof = { ...consumed, finding: 'unknown', evidence: null };
    expect(settle(5, intentFor(unknown, 'late-unknown'), unknown).state).toBe('settled');
    fixture.reopen();
    expect(inspectKernelInputDisposition(fixture.db, first.receipt)).toBe('consumed');
    expect(inspectKernelInputDisposition(fixture.db, second.receipt)).toBe('unknown');
    expect(inspectKernelInputProofInDb(fixture.db, intent, false)).toEqual(receipt);

    const accepted: ExecutionInputProof = {
      ...consumed,
      finding: 'accepted',
      obligation: second.receipt,
      selected: sibling,
    };
    expect(settle(6, intentFor(accepted, 'sibling-accepted'), accepted).state).toBe('settled');
    expect(inspectKernelInputDisposition(fixture.db, second.receipt)).toBe('accepted');
    const notSubmitted: ExecutionInputProof = {
      kind: 'non-submission',
      reason: 'removed-before-processing',
      obligation: second.receipt,
      selected: sibling,
      boundary: 'receiver-read-back',
      evidence: { ...evidence, ref: 'original-removal' },
    };
    expect(settle(7, intentFor(notSubmitted, 'removed-unprocessed'), notSubmitted).state).toBe(
      'settled'
    );
    expect(inspectKernelInputDisposition(fixture.db, second.receipt)).toBe('non-submission');
    const contradictsIntake: ExecutionInputProof = {
      ...notSubmitted,
      reason: 'refused-before-contact',
      boundary: 'before-provider-contact',
      evidence: { ...evidence, ref: 'contradictory-refusal' },
    };
    expect(
      settle(9, intentFor(contradictsIntake, 'contradictory-refusal'), contradictsIntake).state
    ).toBe('settled');
    expect(inspectKernelInputDisposition(fixture.db, second.receipt)).toBe('unknown');
    expect(inspectKernelInputDisposition(fixture.db, first.receipt)).toBe('consumed');

    expect(() =>
      fixture.db.sqlite
        .prepare(`UPDATE control_execution_steps
      SET invocation_json=json_set(invocation_json, '$.carriage.kernelInput.proof.finding', 'accepted')
      WHERE execution_id=? AND step_id=?`)
        .run(execution.ref.executionId, intent.requestId)
    ).toThrow('Execution step identity is immutable');
    expect(inspectKernelInputProofInDb(fixture.db, intent, true)).toEqual(receipt);
  });

  const scopedReleaseProofOrderingScenarios = [
    'fence',
    'handoff',
    'fence with an unrelated unknown volume',
    'fence with a disjoint volume writer still in flight',
    'fence with an unbounded unknown writer',
    'fence with an unbounded writer still in flight',
  ] as const;
  it.each(scopedReleaseProofOrderingScenarios)(
    'applies scoped release when %s commits first',
    (first) => {
      const fixture = journalFixture();
      const root: ExecutionJournalAdmission = {
        ...fixture.execution,
        definitionVersion: CORE_SCHEDULER_EXECUTION_DEFINITION,
        exclusionRefs: ['turn:original', 'volume:still-writable'],
      };
      const grant: ExecutionGrant = {
        attemptId: testEntityId('attempt', 'scoped-release'),
        backendId: 'nanohost',
        bindingRef: 'original-binding',
        inputRef: 'original-package',
        operationId: 'original-release',
        execution: root.ref,
        turnId: root.workId,
        generation: 'original-generation',
        deadline: '2026-11-21T10:00:00.000Z',
      };
      const proposed = (
        id: number,
        kind: ExecutionJournalIntent['control']['kind']
      ): ExecutionJournalIntent => {
        const base = fixture.intent(id);
        return {
          ...base,
          execution: root,
          control: {
            ...base.control,
            kind,
            definitionVersion: root.definitionVersion,
            attemptId: grant.attemptId,
            operationId: grant.operationId,
          },
        };
      };
      const handoffKinds = [
        'terminal-publication',
        'output',
        'evidence',
        'outside-workspace-collection',
      ] as const;
      const unboundedWriter =
        first === 'fence with an unbounded unknown writer' ||
        first === 'fence with an unbounded writer still in flight';
      const disjointWriter =
        first === 'fence with an unrelated unknown volume' ||
        first === 'fence with a disjoint volume writer still in flight';
      const lateWriter = first.endsWith('still in flight');
      const materialize = proposed(22, 'materialize');
      const writer = {
        ...materialize,
        control: {
          ...materialize.control,
          operationId: unboundedWriter ? 'outstanding-create' : grant.operationId,
          target: disjointWriter
            ? { backendKind: 'nanohost', targetId: 'volume:still-writable', allocationRef: null }
            : null,
        },
      };
      const settleWriterUnknown = () => {
        const current = readExecutionJournalRoot(fixture.db, root.ref);
        settleExecutionJournalStep(fixture.db, {
          ref: { execution: root.ref, stepId: writer.stepId },
          expectedExecutionRevision: current.revision,
          state: 'unknown',
          outputRefs: [],
          span: {
            ...writer.span,
            endTimeUnixNano: writer.span.startTimeUnixNano,
            status: { code: 'ERROR' },
          },
          nextPhase: current.phase,
          terminalCause: current.terminalCause,
          exclusionRefs: current.exclusionRefs,
        });
      };
      fixture.db.sqlite.transaction(() => {
        const operations = [grant.operationId, ...handoffKinds.map((kind) => `original-${kind}`)];
        if (unboundedWriter) operations.push(writer.control.operationId);
        for (const [index, operationId] of operations.entries()) {
          const step = proposed(10 + index, 'admit');
          expect(
            admitKernelSchedulerGrantInDb(
              fixture.db,
              { ...step, control: { ...step.control, operationId, invocationId: operationId } },
              { ...grant, operationId },
              () => true
            ).state
          ).toBe('settled');
        }
        const cancel = proposed(1, 'cancel');
        if (unboundedWriter || disjointWriter) {
          writeExecutionJournalIntent(fixture.db, writer);
          if (!lateWriter) settleWriterUnknown();
        }
        const opened = writeExecutionJournalIntent(fixture.db, cancel);
        const { revision } = readExecutionJournalRoot(fixture.db, root.ref);
        settleExecutionJournalStep(fixture.db, {
          ref: opened.ref,
          expectedExecutionRevision: revision,
          state: 'completed',
          outputRefs: [],
          span: {
            ...cancel.span,
            endTimeUnixNano: cancel.span.startTimeUnixNano,
            status: { code: 'OK' },
          },
          nextPhase: 'closing',
          terminalCause: 'user-cancelled',
          exclusionRefs: root.exclusionRefs,
        });
      })();
      const intentFor = (
        key: string,
        sourceOwner: string,
        value: unknown,
        operation = grant.operationId
      ): ExecutionProofIntent => {
        const occurrence = {
          deploymentId: 'fixture-deployment',
          sourceOwner,
          verb: 'apply-execution-proof',
          occurrenceKey: key,
        } as const;
        return {
          ...occurrence,
          requestId: storageRequestId(occurrence),
          target: { ...grant, operationId: operation },
          expectedGeneration: grant.generation,
          inputDigest: sha256CanonicalJson(value),
        };
      };
      const record = (
        id: number,
        evidence: Exclude<KernelExecutionEvidence, { kind: 'submission' }>
      ) => {
        const kind =
          evidence.kind === 'fence'
            ? 'fence'
            : evidence.handoff.kind === 'terminal-publication'
              ? 'terminal-publication'
              : 'collect';
        const proposal = proposed(id, kind);
        return fixture.db.sqlite.transaction(() =>
          commitKernelExecutionEvidenceInDb(
            fixture.db,
            {
              ...proposal,
              control: {
                ...proposal.control,
                operationId: evidence.intent.target.operationId,
              },
            },
            evidence,
            true,
            () => true
          )
        )();
      };
      const fences = (
        scope: string,
        operation = grant.operationId
      ): Extract<KernelExecutionEvidence, { kind: 'fence' }> => {
        const proof = {
          kind: 'fence',
          fence: { backendId: grant.backendId, ref: `native:${scope}`, digest: 'a'.repeat(64) },
          coveredScopeRefs: [scope],
        } as const;
        return {
          version: 1,
          kind: 'fence',
          intent: intentFor(`${operation}:${scope}`, grant.backendId, proof, operation),
          proof: { ...proof, coveredScopeRefs: [...proof.coveredScopeRefs] },
        };
      };
      const addHandoffs = () => {
        for (const [index, kind] of handoffKinds.entries()) {
          const handoff = {
            kind,
            owner: { kind: 'workspace', workspaceId: testEntityId('ws', 'handoff-owner') },
            ref: `workspace:${kind}`,
            digest: 'b'.repeat(64),
          } as const;
          expect(
            record(3 + index, {
              version: 1,
              kind: 'handoff',
              intent: intentFor(kind, 'workspace', handoff, `original-${kind}`),
              handoff,
            }).state
          ).toBe('settled');
        }
      };
      const partial = proposed(7, 'release');
      const release = (intent: ExecutionJournalIntent, revision: number, eligible = true) =>
        fixture.db.sqlite.transaction(() =>
          releaseKernelExecutionScopesInDb(fixture.db, intent, grant, revision, () => eligible)
        )();

      if (first !== 'handoff') expect(record(2, fences('turn:original')).state).toBe('settled');
      else addHandoffs();
      const before = readExecutionJournalRoot(fixture.db, root.ref);
      const fence = fences('turn:original');
      expect(
        record(2, {
          ...fence,
          intent: {
            ...fence.intent,
            target: { ...grant, operationId: 'unadmitted-operation' },
          },
        })
      ).toEqual({ state: 'conflict' });
      expect(release(partial, before.revision)).toEqual({ state: 'unknown' });
      if (first !== 'handoff') addHandoffs();
      else expect(record(2, fences('turn:original')).state).toBe('settled');

      expect(release(partial, before.revision)).toEqual({ state: 'conflict' });
      const current = readExecutionJournalRoot(fixture.db, root.ref);
      if (unboundedWriter) {
        const decision = release(partial, current.revision);
        if (lateWriter) fixture.db.sqlite.transaction(settleWriterUnknown)();
        fixture.reopen();
        expect(kernelSchedulerScopeIsHeld(fixture.db, ['turn:original'])).toBe(true);
        expect(readExecutionJournalRoot(fixture.db, root.ref).exclusionRefs).toEqual(
          root.exclusionRefs
        );
        expect(decision).toEqual({ state: 'unknown' });
        expect(record(8, fences('turn:original', writer.control.operationId)).state).toBe(
          'settled'
        );
        expect(
          release(partial, readExecutionJournalRoot(fixture.db, root.ref).revision).state
        ).toBe('settled');
        fixture.reopen();
        expect(kernelSchedulerScopeIsHeld(fixture.db, ['turn:original'])).toBe(false);
        expect(kernelSchedulerScopeIsHeld(fixture.db, ['volume:still-writable'])).toBe(true);
        return;
      }
      expect(release(partial, current.revision, false)).toEqual({ state: 'unknown' });
      const partialReceipt = release(partial, current.revision);
      expect(partialReceipt.state).toBe('settled');
      if (lateWriter) fixture.db.sqlite.transaction(settleWriterUnknown)();
      fixture.reopen();
      expect(release(partial, current.revision, false)).toEqual(partialReceipt);
      expect(release(partial, current.revision + 1, false)).toEqual({ state: 'conflict' });
      expect(
        release(
          {
            ...partial,
            carriage: { ...partial.carriage, operation: 'changed-release' },
          },
          current.revision,
          false
        )
      ).toEqual({ state: 'conflict' });
      expect(readExecutionJournalRoot(fixture.db, root.ref)).toMatchObject({
        phase: 'closing',
        terminalCause: 'user-cancelled',
        exclusionRefs: ['volume:still-writable'],
      });
      expect(kernelSchedulerScopeIsHeld(fixture.db, ['volume:still-writable'])).toBe(true);
      expect(kernelSchedulerScopeIsHeld(fixture.db, ['turn:original', 'volume:disjoint'])).toBe(
        false
      );
      expect(record(8, fences('volume:still-writable')).state).toBe('settled');
      if (disjointWriter) {
        expect(
          release(proposed(9, 'release'), readExecutionJournalRoot(fixture.db, root.ref).revision)
            .state
        ).toBe('settled');
        expect(readExecutionJournalRoot(fixture.db, root.ref)).toMatchObject({
          phase: 'closed',
          exclusionRefs: [],
        });
        return;
      }
      const diagnostic = proposed(21, 'observe');
      const open = fixture.db.sqlite.transaction(() =>
        writeExecutionJournalIntent(fixture.db, diagnostic)
      )();
      const pending = readExecutionJournalRoot(fixture.db, root.ref);
      const final = proposed(9, 'release');
      expect(release(final, pending.revision)).toEqual({ state: 'unknown' });
      expect(readExecutionJournalRoot(fixture.db, root.ref).exclusionRefs).toEqual([
        'volume:still-writable',
      ]);
      const ended = {
        ref: open.ref,
        expectedExecutionRevision: pending.revision,
        outputRefs: [],
        state: 'completed' as const,
        span: {
          ...diagnostic.span,
          endTimeUnixNano: diagnostic.span.startTimeUnixNano,
          status: { code: 'OK' as const },
        },
        terminalCause: 'late-diagnostic',
        exclusionRefs: pending.exclusionRefs,
      };
      expect(() =>
        fixture.db.sqlite.transaction(() =>
          settleExecutionJournalStep(fixture.db, { ...ended, nextPhase: 'open' })
        )()
      ).toThrow('A closing Core scheduler execution cannot reopen.');
      fixture.db.sqlite.transaction(() =>
        settleExecutionJournalStep(fixture.db, { ...ended, nextPhase: 'closing' })
      )();
      const closeRevision = readExecutionJournalRoot(fixture.db, root.ref).revision;
      const finalReceipt = release(final, closeRevision);
      expect(finalReceipt.state).toBe('settled');
      fixture.reopen();
      expect(release(final, closeRevision, false)).toEqual(finalReceipt);
      expect(readExecutionJournalRoot(fixture.db, root.ref)).toMatchObject({
        phase: 'closed',
        terminalCause: 'user-cancelled',
        exclusionRefs: [],
      });
    }
  );

  it('preserves the image reconciliation outcome when its earlier abandonment cause differs', () => {
    const f = journalFixture();
    const original = f.intent();
    const reconciliation = f.intent(2);
    f.db.sqlite.transaction(() => {
      const finish = (proposal: ExecutionJournalIntent, cause: string) => {
        const invocation = writeExecutionJournalIntent(f.db, proposal);
        settleExecutionJournalStep(f.db, {
          ref: invocation.ref,
          expectedExecutionRevision: readExecutionJournalRoot(f.db, f.execution.ref).revision,
          state: 'failed',
          outputRefs: [],
          span: {
            ...proposal.span,
            endTimeUnixNano: proposal.span.startTimeUnixNano,
            status: { code: 'ERROR' },
          },
          nextPhase: 'closing',
          terminalCause: cause,
          exclusionRefs: f.execution.exclusionRefs,
        });
      };
      finish(original, 'Original image acquisition abandoned.');
      finish(
        {
          ...reconciliation,
          control: { ...reconciliation.control, kind: 'consume-receipt' },
        },
        'Original image acquisition outcome remains unknown.'
      );
    })();
    f.reopen();
    expect(readExecutionJournalRoot(f.db, f.execution.ref).terminalCause).toBe(
      'Original image acquisition outcome remains unknown.'
    );
  });

  it('keys a consumed receipt by the original binding, operation and sequence', () => {
    const f = journalFixture();
    const tuple = {
      harnessBindingRef: 'original-binding',
      operationId: 'original-operation',
      sequence: 1,
      resultFingerprint: 'a'.repeat(64),
    };
    const consumer = 'workspace:original-consumer';
    const commit = (key: typeof tuple, owner: string) =>
      controlStoreFor(f.db.sqlite).write(() =>
        recordCoreHarnessConsumption(f.db, key, owner, new Date().toISOString())
      );
    commit(tuple, consumer);
    commit(tuple, consumer);
    f.reopen();
    expect(readCoreHarnessConsumption(f.db, tuple)).toBe(consumer);
    expect(() =>
      readCoreHarnessConsumption(f.db, { ...tuple, resultFingerprint: 'b'.repeat(64) })
    ).toThrow('retained consumer acknowledgement conflicts');
    expect(() => commit(tuple, 'workspace:changed-consumer')).toThrow(
      'consumer acknowledgement replay conflicts'
    );
  });

  it('binds idle Harness consumption to its exact predecessor, Core occupancy and first clock', () => {
    const { f, attempt } = schedulerGrantFixture();
    const original = ControlCoreIdleHarnessConsumptionInputSchema.parse({
      key: {
        harnessBindingRef: 'idle-harness-binding',
        operationId: 'b'.repeat(64),
        sequence: 2,
        resultFingerprint: 'a'.repeat(64),
      },
      consumer: {
        workspaceId: attempt.workspaceId,
        threadId: attempt.threadId,
        launchId: testEntityId('launch', 'idle-consumption'),
        harnessHandleId: 'idle-agent-session-binding',
      },
      observedAt: '2026-11-20T08:00:01.000Z',
    });
    const { observedAt, ...verified } = original;
    const readOriginal = vi.fn<() => typeof verified | null>(() => null);
    const acknowledge = (input = original) =>
      f.db.sqlite
        .transaction(() => recordCoreIdleHarnessConsumptionInDb(f.db, input, readOriginal))
        .immediate();
    expect(() => acknowledge()).toThrow(
      'Idle Harness consumption has no exact Native predecessor.'
    );
    expect(inspectCoreHarnessConsumption(f.db, verified.key)).toBeNull();
    readOriginal.mockReturnValue({
      ...verified,
      consumer: {
        ...verified.consumer,
        harnessHandleId: 'replaced-binding',
      },
    });
    expect(() => acknowledge()).toThrow(
      'Idle Harness consumption has no exact Native predecessor.'
    );
    expect(inspectCoreHarnessConsumption(f.db, verified.key)).toBeNull();
    readOriginal.mockReturnValue(verified);
    const accepted = acknowledge();
    expect(accepted).toEqual({
      state: 'applied',
      receipt: {
        key: verified.key,
        consumer: canonicalJsonText(verified.consumer),
        acknowledgedAt: observedAt,
      },
    });
    f.reopen();
    expect(acknowledge({ ...original, observedAt: '2026-11-20T08:00:02.000Z' })).toEqual({
      state: 'inspect-original',
      receipt: accepted.receipt,
    });
    const key = { ...verified.key, resultFingerprint: 'c'.repeat(64) };
    readOriginal.mockReturnValue({ ...verified, key });
    expect(() => acknowledge({ ...original, key })).toThrow(
      'retained consumer acknowledgement conflicts'
    );
    readOriginal.mockReturnValue(verified);
    bindSchedulerExecutionAttemptSession(f.db, {
      attemptId: attempt.attemptId,
      launchId: verified.consumer.launchId,
    });
    expect(() => acknowledge()).toThrow('Idle Harness consumption has a live Core attempt.');
    markSchedulerExecutionAttemptClosing(f.db, {
      attemptId: attempt.attemptId,
      cause: 'turn-failed',
    });
    expect(() => acknowledge()).toThrow('Idle Harness consumption has a live Core attempt.');
    expect(inspectCoreHarnessConsumption(f.db, verified.key)).toEqual({
      consumer: accepted.receipt.consumer,
      acknowledgedAt: observedAt,
    });
  });

  it('keeps a nested unknown child immutable when the parent completes and late inspection is linked', async () => {
    const f = journalFixture();
    const parent = f.intent();
    const parentInvocation = controlStoreFor(f.db.sqlite).write(() =>
      writeExecutionJournalIntent(f.db, parent)
    );
    const child: ExecutionJournalIntent = {
      ...f.intent(2),
      parentStepId: parent.stepId,
      parent: { ref: parentInvocation.ref, deadlineUnixNano: parent.control.deadlineUnixNano },
      span: { ...openSpan(3), parentSpanId: parent.span.spanId },
    };
    const childInvocation = controlStoreFor(f.db.sqlite).write(() =>
      writeExecutionJournalIntent(f.db, child)
    );
    const unknownInput = await ending(f, child, 'unknown');
    const unknown = controlStoreFor(f.db.sqlite).write(() =>
      settleExecutionJournalStep(f.db, unknownInput)
    );
    const completedParent = await ending(f, parent);
    const endedParent = controlStoreFor(f.db.sqlite).write(() =>
      settleExecutionJournalStep(f.db, completedParent)
    );
    const inspectionInput = f.intent(3);
    const inspection: ExecutionJournalIntent = {
      ...inspectionInput,
      inspectedStep: childInvocation.ref,
      control: { ...inspectionInput.control, kind: 'inspect-cleanup' },
      carriage: { ...inspectionInput.carriage, operation: 'image.inspect' },
      span: {
        ...openSpan(4),
        parentSpanId: f.execution.span.spanId,
        links: [
          {
            traceId: unknown.span.traceId,
            spanId: unknown.span.spanId,
            flags: 1,
            attributes: [],
            droppedAttributesCount: 0,
          },
        ],
      },
    };
    controlStoreFor(f.db.sqlite).write(() => writeExecutionJournalIntent(f.db, inspection));
    const inspectionEnd = await ending(f, inspection);
    const inspected = controlStoreFor(f.db.sqlite).write(() =>
      settleExecutionJournalStep(f.db, inspectionEnd)
    );
    f.reopen();
    expect(await f.reader.readLinkedInspections(childInvocation.ref)).toStrictEqual([
      { inspectedStep: childInvocation.ref, inspection: inspected },
    ]);
    expect(await f.reader.readEndedSteps(parent.execution.ref)).toStrictEqual([
      endedParent,
      unknown,
      inspected,
    ]);
    expect(
      (await f.reader.readEndedSteps(parent.execution.ref)).find(
        (step) => step.ref.stepId === child.stepId
      )
    ).toStrictEqual(unknown);
    expect(await f.reader.readInvocation(childInvocation.ref)).toMatchObject({
      state: 'unknown',
      parent: child.parent,
      remainingMs: 0,
      control: { deadlineUnixNano: child.control.deadlineUnixNano },
    });
    const rewrite = await ending(f, child);
    expect(() =>
      controlStoreFor(f.db.sqlite).write(() => settleExecutionJournalStep(f.db, rewrite))
    ).toThrow();
    expect((await f.reader.readExecution(parent.execution.ref)).exclusionRefs).toEqual(
      f.execution.exclusionRefs
    );
    expect(
      (await f.reader.readEndedSteps(parent.execution.ref)).find(
        (step) => step.ref.stepId === child.stepId
      )
    ).toStrictEqual(unknown);
  });

  it.each([false, true])(
    'runs kernel repair with Server work absent, revoked=%s',
    async (revoked) => {
      const fixture = journalFixture();
      const coreDb = fixture.db;
      const userId = ensureLocalUser(coreDb);
      const requestActor = { kind: 'local' as const, userId };
      const actor = { kind: 'user' as const, id: userId };
      const principal = { kind: 'human' as const, id: userId };
      const server = { owner: { kind: 'server' }, kind: 'server', id: 'server' } as const;
      const allocationRef = 'repair-allocation';
      const policy = validatePolicyDocument({
        schemaVersion: 1,
        statements: [
          {
            id: allocationRef,
            kind: 'permission',
            state: 'active',
            effect: 'allow',
            author: principal,
            authority: { kind: 'human', userId },
            authoredAt: new Date().toISOString(),
            scope: {
              subjects: [principal],
              actions: ['repair.model-call'],
              resources: [{ kind: 'container', container: server }],
            },
            lifetime: { anchor: server },
            grant: {
              kind: 'repair.model-call',
              scope: 'server',
              unit: 'model-call',
              window: 'utc-day',
            },
          },
        ],
      });
      const decisionId = allocateEntityId('pd');
      const permission = {
        coreDb,
        ownerScope: 'server' as const,
        policyEngineVersion: 'nanocore-policy:v1',
        policySnapshotId: policyDigest(policy),
        subjectSummary: principal,
        result: 'allow' as const,
        reasonCode: 'granted',
        auditActor: actor,
      };
      try {
        await recordProductPermissionDecision({
          ...permission,
          decisionId: allocateEntityId('pd'),
          action: 'workspace.configure',
          resourceSummary: { policyRevision: policyDigest(policy) },
          contextSummary: { operation: 'policy.write' },
          enforcementPoint: 'policy.write@decide',
        });
        await recordProductPermissionDecision({
          ...permission,
          decisionId,
          action: 'repair.model-call',
          resourceSummary: { route: 'primary' },
          contextSummary: { operation: 'repair.model-call' },
          enforcementPoint: 'repair.model-call@admit',
        });
        const backend = createEncryptedFileVaultBackend({
          masterKey: Buffer.alloc(32, 9),
          storeDir: join(fixture.root, 'server', 'vault'),
        });
        const referenceId = allocateEntityId('vault');
        backend.store({
          referenceId,
          material: 'private fixture value',
          metadata: { ownerScope: 'server' },
        });
        await createVaultReference(coreDb, {
          referenceId,
          ownerScope: 'server',
          displayName: 'Repair provider fixture',
          secretKind: 'provider-api-key',
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://server/vault/${referenceId}`,
        });

        const runtime = createRuntimeConfigManager({
          dataRoot: fixture.root,
          initialSnapshot: createInMemoryRuntimeConfigSnapshot({
            dataRoot: fixture.root,
            openKitConfig: { policy: { mediation: policy } },
            providerRegistry: new ProviderRegistry([
              {
                id: 'repair-provider',
                displayName: 'Repair fixture',
                vendor: 'openai',
                kind: 'direct',
                models: ['gpt-5.1'],
                secretRef: `vault://${referenceId}`,
              },
            ]),
            gatewayConfig: {
              schemaVersion: 1,
              enabled: true,
              logicalModels: [
                {
                  id: 'repair-model',
                  displayName: 'Repair model',
                  contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
                  routes: [
                    {
                      id: 'primary',
                      providerProfileId: 'repair-provider',
                      providerModel: 'gpt-5.1',
                    },
                  ],
                },
              ],
            },
          }),
        });
        await runtime.bindNativePolicyPublication(coreDb);
        const draft = fixture.intent(1);
        const entry: ExecutionJournalIntent = {
          ...draft,
          execution: {
            ...draft.execution,
            definitionVersion: CORE_REPAIR_EXECUTION_DEFINITION,
          },
          control: {
            ...draft.control,
            definitionVersion: CORE_REPAIR_EXECUTION_DEFINITION,
            kind: 'admit',
            actor,
            permittingDecisionRef: decisionId,
            attemptId: 'original-repair',
            authorityRefs: ['role:repair'],
          },
        };
        const linkedSpan = (id: number, predecessor: ExecutionJournalSpan) => ({
          ...openSpan(id),
          parentSpanId: entry.execution.span.spanId,
          links: [
            {
              traceId: predecessor.traceId,
              spanId: predecessor.spanId,
              flags: 0,
              attributes: [],
              droppedAttributesCount: 0,
            },
          ],
        });
        const reservedSpan = linkedSpan(30, entry.span);
        const callId = allocateEntityId('cap');
        const contact = vi.fn();
        const path = serverStoragePath(fixture.root, 'server-work');
        expect(existsSync(path)).toBe(false);
        const run = () =>
          runKernelRepair({
            coreDb,
            runtimeConfig: () => runtime.current(),
            vaultBackend: () => backend,
            actor: requestActor,
            logicalModelId: 'repair-model',
            signal: new AbortController().signal,
            admission: { callId, routeRef: 'primary', allocationRef, inputDigest: 'a'.repeat(64) },
            entry,
            reserve: (intent) => ({
              ...entry,
              stepId: 'prepare-reserve',
              inspectedStep: intent.target.entryStep,
              control: { ...entry.control, kind: 'reserve', invocationId: intent.requestId },
              span: reservedSpan,
            }),
            terminal: (reservation) => ({
              ...entry,
              stepId: 'prepare-terminal',
              inspectedStep: reservation.result.step,
              control: { ...entry.control, kind: 'terminal-publication' },
              span: linkedSpan(31, reservedSpan),
            }),
            attempt: async ({ execution }, transport) => {
              if (revoked) await revokeVaultReference(coreDb, { referenceId });
              await transport.finalRequestAdmission({
                payload: { input: 'fixture' },
                contextWindowTokens: 1000,
                outputReserveTokens: 10,
              });
              contact();
              execution.commit();
              return { disposition: 'succeeded', reply: 'repaired', inputTokens: 2 };
            },
          });
        const result = await run();
        const steps = await fixture.reader.readEndedSteps(entry.execution.ref);
        expect(steps.map(({ control }) => control.kind)).toEqual([
          'admit',
          'reserve',
          'terminal-publication',
        ]);
        if (revoked) {
          expect(result).toMatchObject({
            state: 'ready',
            value: { state: 'refused', reason: 'vault' },
          });
          expect(contact).not.toHaveBeenCalled();
        } else {
          expect(result).toMatchObject({
            state: 'ready',
            value: { state: 'succeeded', reply: 'repaired' },
          });
          await expect(run()).resolves.toMatchObject({
            state: 'ready',
            value: { state: 'terminal' },
          });
          expect(contact).toHaveBeenCalledTimes(1);
        }
        const retained = listServerAuditEvents(coreDb).filter(
          (event) => event.action === 'repair.model-call'
        );
        expect(retained).toEqual([
          expect.objectContaining({
            actor,
            permissionDecisionId: decisionId,
            outcome: revoked ? 'failed' : 'succeeded',
          }),
        ]);
        expect(existsSync(path)).toBe(false);
      } finally {
        await shutdownControlStoreWorkerClient();
      }
    }
  );

  it('deducts one repair slot and atomically settles the original terminal Audit', async () => {
    const f = journalFixture();
    const allocation = {
      kind: 'repair.model-call',
      scope: 'server',
      unit: 'model-call',
      window: 'utc-day',
      limit: 1,
    } as const;
    const prepare = (n: number) => {
      const draft = f.intent(n);
      const execution = {
        ...draft.execution,
        ref: { ...draft.execution.ref, executionId: `repair-${n}` },
        definitionVersion: CORE_REPAIR_EXECUTION_DEFINITION,
      };
      const entry: ExecutionJournalIntent = {
        ...draft,
        execution,
        control: {
          ...draft.control,
          definitionVersion: execution.definitionVersion,
          kind: 'admit',
          attemptId: `repair-attempt-${n}`,
          permittingDecisionRef: testEntityId('pd', `repair-decision-${n}`),
          authorityRefs: ['role:repair'],
        },
        carriage: { ...draft.carriage, operation: 'repair.model-call' },
      };
      const choice = {
        callId: `repair-call-${n}`,
        routeRef: 'route:repair',
        allocationRef: 'allocation:server',
        policyRevision: `sha256:${'b'.repeat(64)}`,
        inputDigest: 'a'.repeat(64),
      };
      const open = (qualified: boolean) =>
        controlStoreFor(f.db.sqlite).write(() =>
          admitRepairCallEntryInDb(f.db, entry, choice, () => qualified)
        );
      expect(open(false)).toEqual({ state: 'unknown' });
      const admitted = open(true);
      if (admitted.state !== 'settled')
        throw new Error('Fixture did not admit the original repair.');
      expect(open(false)).toEqual(admitted);
      const intent = admitted.receipt;
      const proposal: ExecutionJournalIntent = {
        ...entry,
        stepId: `reserve-${n}`,
        inspectedStep: intent.target.entryStep,
        control: { ...entry.control, kind: 'reserve', invocationId: intent.requestId },
        span: {
          ...openSpan(n + 20),
          parentSpanId: execution.span.spanId,
          links: [
            {
              traceId: entry.span.traceId,
              spanId: entry.span.spanId,
              flags: 0,
              attributes: [],
              droppedAttributesCount: 0,
            },
          ],
        },
      };
      return { intent, proposal, entry, choice };
    };
    const prepared = [prepare(1), prepare(2)] as const;
    const [{ intent: original, proposal: originalProposal, entry, choice }] = prepared;
    f.reopen();
    const admit = (draft = entry, input = choice, qualified = true) =>
      controlStoreFor(f.db.sqlite).write(() =>
        admitRepairCallEntryInDb(f.db, draft, input, () => qualified)
      );
    expect(admit(entry, choice, false)).toEqual({ state: 'settled', receipt: original });
    expect(
      admit({
        ...entry,
        execution: {
          ...entry.execution,
          ref: { ...entry.execution.ref, executionId: 'substituted-repair' },
        },
        stepId: 'substituted-entry',
        control: {
          ...entry.control,
          attemptId: 'substituted-attempt',
          invocationId: 'substituted-invocation',
        },
      })
    ).toEqual({ state: 'conflict' });
    const otherActor = { kind: 'user' as const, id: testEntityId('usr', 'different-repair-user') };
    expect(admit({ ...entry, control: { ...entry.control, actor: otherActor } })).toEqual({
      state: 'conflict',
    });
    expect(admit(entry, { ...choice, routeRef: 'route:replacement' })).toEqual({
      state: 'conflict',
    });
    expect(admit(entry, { ...choice, inputDigest: 'c'.repeat(64) })).toEqual({ state: 'conflict' });
    expect(
      f.db.sqlite.prepare('SELECT 1 FROM control_executions WHERE id=?').get('substituted-repair')
    ).toBeUndefined();
    expect(
      controlStoreFor(f.db.sqlite).write(() =>
        commitRepairReservationStep(f.db, original, originalProposal, () => null, true)
      )
    ).toEqual({ state: 'unknown' });
    expect(
      controlStoreFor(f.db.sqlite).write(() =>
        commitRepairReservationStep(
          f.db,
          original,
          originalProposal,
          () => ({
            allocationRef: original.target.allocationRef,
            policyRevision: `sha256:${'c'.repeat(64)}`,
            allocation,
          }),
          true
        )
      )
    ).toEqual({ state: 'unknown' });
    expect(inspectRepairReservationStep(f.db, original, true)).toEqual({ state: 'absent' });
    const results = await Promise.all(
      prepared.map(async ({ intent, proposal }) =>
        controlStoreFor(f.db.sqlite).write(() =>
          commitRepairReservationStep(
            f.db,
            intent,
            proposal,
            (entry) => ({
              allocationRef: entry.target.allocationRef,
              policyRevision: entry.expectedGeneration,
              allocation,
            }),
            true
          )
        )
      )
    );
    const winner = results[0];
    expect(winner).toMatchObject({ state: 'reserved-now' });
    expect(results[1]).toEqual({ state: 'refused', reason: 'budget' });

    f.reopen();
    expect(inspectRepairReservationStep(f.db, original, true)).toEqual({
      ...winner,
      state: 'reserved',
    });
    expect(
      inspectRepairReservationStep(f.db, { ...original, inputDigest: 'changed' }, true)
    ).toEqual({ state: 'conflict' });
    expect(inspectRepairReservationStep(f.db, prepared[1]!.intent, false)).toEqual({
      state: 'refused',
      reason: 'budget',
    });
    const endedBeforeTerminal = await f.reader.readEndedSteps(original.target.entryStep.execution);
    expect(endedBeforeTerminal.map(({ control }) => control.kind)).toEqual(['admit', 'reserve']);
    if (winner?.state !== 'reserved-now') throw new Error('Repair fixture did not reserve.');
    const { reservation } = winner;
    const reserveSpan = prepared[0]!.proposal.span;
    const terminal: ExecutionJournalIntent = {
      ...prepared[0]!.proposal,
      stepId: 'candidate-terminal',
      inspectedStep: reservation.result.step,
      control: { ...prepared[0]!.proposal.control, kind: 'terminal-publication' },
      span: {
        ...openSpan(50),
        parentSpanId: prepared[0]!.proposal.execution.span.spanId,
        links: [
          {
            traceId: reserveSpan.traceId,
            spanId: reserveSpan.spanId,
            flags: 0,
            attributes: [],
            droppedAttributesCount: 0,
          },
        ],
      },
    };
    const outcome = { disposition: 'unknown', inputTokens: 18 } as const;
    const settle = (draft = terminal) =>
      f.db.sqlite.transaction(() =>
        commitRepairTerminalAuditInDb(f.db, reservation, draft, outcome)
      )();
    const contradictory = [
      { ...terminal, control: { ...terminal.control, actor: otherActor } },
      { ...terminal, control: { ...terminal.control, attemptId: 'substituted-attempt' } },
      {
        ...terminal,
        control: {
          ...terminal.control,
          permittingDecisionRef: testEntityId('pd', 'different-repair-decision'),
        },
      },
      { ...terminal, execution: prepared[1]!.proposal.execution },
      { ...terminal, inspectedStep: original.target.entryStep },
    ];
    for (const draft of contradictory) expect(settle(draft)).toEqual({ state: 'conflict' });
    f.db.sqlite.exec(`CREATE TRIGGER fixture_refuse_terminal BEFORE INSERT ON control_execution_steps
      WHEN NEW.step_id LIKE 'repair-terminal:%' BEGIN SELECT RAISE(ABORT, 'fixture refuse terminal'); END`);
    expect(settle).toThrow('fixture refuse terminal');
    expect(listServerAuditEvents(f.db)).toEqual([]);
    expect(inspectRepairReservationStep(f.db, original, false).state).toBe('reserved');
    f.db.sqlite.exec('DROP TRIGGER fixture_refuse_terminal');

    const recorded = settle();
    expect(recorded.state).toBe('settled');
    expect(settle()).toEqual(recorded);
    const divergent = f.db.sqlite.transaction(() =>
      commitRepairTerminalAuditInDb(f.db, reservation, terminal, {
        disposition: 'succeeded',
        inputTokens: 18,
      })
    )();
    expect(divergent).toEqual({ state: 'conflict' });
    f.reopen();
    if (recorded.state !== 'settled') throw new Error('Fixture did not persist terminal Audit.');
    expect(settle()).toEqual(recorded);
    for (const draft of contradictory) expect(settle(draft)).toEqual({ state: 'conflict' });
    expect(inspectRepairReservationStep(f.db, original, false)).toEqual({
      state: 'terminal',
      auditEventId: recorded.receipt,
    });
    expect(listServerAuditEvents(f.db)).toEqual([
      expect.objectContaining({
        id: recorded.receipt,
        action: 'repair.model-call',
        outcome: 'unknown',
        resource: `repair-call:${original.target.callId}`,
        permissionDecisionId: terminal.control.permittingDecisionRef,
      }),
    ]);
    const terminalStep = await f.reader.readInvocation({
      execution: original.target.entryStep.execution,
      stepId: `repair-terminal:${original.requestId}`,
    });
    expect(terminalStep.carriage.repairTerminal).toEqual({ version: 1, outcome });
    expect(terminalStep.control.outputRefs).toContain(recorded.receipt);

    const originalReserve = await f.reader.readInvocation(reservation.result.step);
    const midnight = new Date(Number(originalReserve.clock.admittedUnixNano / 1_000_000n));
    midnight.setUTCHours(24, 0, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(midnight);
      const reserve = ({ intent, proposal }: ReturnType<typeof prepare>) =>
        controlStoreFor(f.db.sqlite).write(() =>
          commitRepairReservationStep(
            f.db,
            intent,
            proposal,
            (originalEntry) => ({
              allocationRef: originalEntry.target.allocationRef,
              policyRevision: originalEntry.expectedGeneration,
              allocation,
            }),
            true
          )
        );
      const nextDay = reserve(prepare(3));
      if (nextDay.state !== 'reserved-now') throw new Error('The UTC allowance did not roll over.');
      const { execution, stepId } = nextDay.reservation.result.step;
      const trigger = f.db.sqlite
        .prepare("SELECT sql FROM sqlite_schema WHERE name='control_execution_steps_settle_once'")
        .pluck()
        .get();
      if (typeof trigger !== 'string') throw new Error('Fixture needs the immutable step trigger.');
      f.db.sqlite.transaction(() => {
        f.db.sqlite.exec('DROP TRIGGER control_execution_steps_settle_once');
        f.db.sqlite
          .prepare(`UPDATE control_execution_steps
            SET invocation_json=json_set(invocation_json, '$.clock.admittedUnixNano', 'unreadable')
            WHERE execution_id=? AND step_id=?`)
          .run(execution.executionId, stepId);
        f.db.sqlite.exec(trigger);
      })();
      f.reopen();
      expect(f.db.sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
      const blocked = prepare(4);
      expect(reserve(blocked)).toEqual({ state: 'unknown' });
      expect(inspectRepairReservationStep(f.db, blocked.intent, true)).toEqual({ state: 'absent' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads original intent after a fresh process opens Core without granting a restarted allowance', () => {
    const f = journalFixture();
    const intent = f.intent();
    const original = controlStoreFor(f.db.sqlite).write(() =>
      writeExecutionJournalIntent(f.db, intent)
    );
    expect(original.remainingMs).toBeGreaterThan(0);
    f.db.sqlite.close();
    const source = `
      import { openCoreDb } from ${JSON.stringify(new URL('../storage/db.ts', import.meta.url).href)};
      import { createExecutionStepJournalReader } from ${JSON.stringify(new URL('./execution-journal.ts', import.meta.url).href)};
      const db = openCoreDb(process.argv[1]);
      try {
        const reader = createExecutionStepJournalReader(db, { kind: 'server' });
        const ref = { execution: { owner: { kind: 'server' }, executionId: process.argv[2] }, stepId: process.argv[3] };
        const invocation = await reader.readInvocation(ref);
        console.log(JSON.stringify({ state: invocation.state, remainingMs: invocation.remainingMs, clock: invocation.clock, deadline: invocation.control.deadlineUnixNano }, (_, value) => typeof value === 'bigint' ? value.toString() : value));
      } finally { db.sqlite.close(); }
    `;
    const output = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        source,
        f.root,
        intent.execution.ref.executionId,
        intent.stepId,
      ],
      { cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8', timeout: 15_000 }
    );
    expect(JSON.parse(output)).toEqual({
      state: 'intent',
      remainingMs: 0,
      clock: {
        processWitness: original.clock.processWitness,
        admittedUnixNano: original.clock.admittedUnixNano.toString(),
        admittedMonotonicNano: original.clock.admittedMonotonicNano.toString(),
      },
      deadline: original.control.deadlineUnixNano?.toString(),
    });
  });
});
