import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { abandonCoreImageJournal } from '../runtime/core-journal-records.js';
import {
  CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
  decodeExecutionJournalSpan,
  executionJournalProcessWitness,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
  settleExecutionJournalStep,
  writeExecutionJournalIntent,
} from '../runtime/execution-journal.js';
import type {
  CoreIdleDeleteReceipt,
  ExecutionJournalIntent,
  ExecutionStepRef,
} from '../runtime/execution-step-journal.js';
import { nonClosedSandboxAttempts } from '../runtime/idle-cleanup-records.js';
import type { NanoHostParticipantOwner } from '../runtime/nanohost-harness-records.js';
import { commandInputHash } from './control-store-input.js';
import {
  type ControlCoreImageResult,
  type CoreJournalDesiredBridge,
  CoreJournalRefusal,
  type CoreJournalWorkerHooks,
} from './core-journal-codecs.js';
import type {
  DesiredStepTransition,
  HostTenureBinding,
  NanoHostCoreReads,
  StorageResult,
} from './core-write-ports.js';
import { type CoreDb, readWorkspaceLifecycle } from './db.js';
import {
  commitRetirementInspectionSettlementInDb,
  createCoreHostObligationHooks,
  evaluateRetainedExactStopForIdleDelete,
  isImageDesiredObjectAlreadyObservable,
  withdrawCancelledImageDesiredObject,
} from './host-desired-obligations.js';
import {
  applyNanoHostDesiredObjectsMutation,
  type HostDesiredSyncObligationHooks,
  readNanoHostDesiredObject,
  reconcileNativeHandoffOutboxInTx,
} from './nanohost-desired-objects-native.js';
import {
  bindIdleParticipantInTransaction,
  closeSandboxParticipantInTransaction,
  joinSandboxParticipantInTransaction,
  settleP3UnknownOperationInTransaction,
  settleParticipantRun,
  withdrawOrContradictP3InspectionInTransaction,
} from './sandbox-participant-native.js';
import {
  beginSandboxStopInTransaction,
  completeSandboxStopAtomicInTransaction,
} from './sandbox-stop-atomic.js';
import { recordSandboxTurnAdmission, recordSandboxTurnSession } from './sandbox-turn-admission.js';

export type { CoreJournalWorkerHooks };

export const IMAGE_TARGET_AUTHORITY_PREFIX = 'image-acquire-target/v1:';

function requireNanoHostEvidenceValue<Value>(
  result: StorageResult<'nanohost', Value> | undefined
): Value {
  if (!result || result.state !== 'ready')
    throw new CoreJournalRefusal('NanoHost runtime evidence is unavailable.');
  return result.value;
}

export function requireCoreImageTargetForObligation(
  target: ControlCoreImageResult['target'],
  nanoHost?: NanoHostCoreReads
): void {
  const admitted = requireNanoHostEvidenceValue(nanoHost?.readTarget(target.targetId));
  if (
    !admitted?.predecessorFenced ||
    !admitted.ready ||
    admitted.targetId !== target.targetId ||
    admitted.identityId !== target.identityId ||
    admitted.deploymentId !== target.deploymentId ||
    admitted.connectionGeneration !== target.connectionGeneration ||
    admitted.physicalEpoch !== target.physicalEpoch
  )
    throw new CoreJournalRefusal('Image execution provenance is unavailable.');
}

export function computeImageTargetAuthority({
  targetId,
  identityId,
  deploymentId,
  physicalEpoch,
}: ControlCoreImageResult['target']): string {
  return (
    IMAGE_TARGET_AUTHORITY_PREFIX +
    commandInputHash({ targetId, identityId, deploymentId, physicalEpoch })
  );
}

export function readCoreImageAcquisitionRefByDrizzle(
  db: CoreDb,
  requestId: string
): ControlCoreImageResult['ref'] | null {
  const rows = drizzle(db.sqlite).all<{ execution_id: string; step_id: string }>(sql`
    SELECT s.execution_id, s.step_id FROM control_execution_steps s
    JOIN control_executions r ON r.id = s.execution_id
    WHERE r.definition_version = ${CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION}
      AND json_extract(s.invocation_json, '$.carriage.operation') = 'image.acquire'
      AND json_extract(s.invocation_json, '$.carriage.requestId') = ${requestId}
      AND json_extract(s.control_json, '$.kind') = 'resolve-setup'
    LIMIT 2
  `);
  if (rows.length > 1) throw new CoreJournalRefusal('Original image invocation is ambiguous.');
  const row = rows[0];
  return row
    ? {
        execution: { owner: { kind: 'server' }, executionId: row.execution_id },
        stepId: row.step_id,
      }
    : null;
}

/**
 * Settles an admitted image result inside the active `core.sqlite` writer transaction (S3 / S8).
 * Called directly from `apply-sync` (with `skipNanoHostPeerCheck: true` because the Sync observer is
 * already authenticated) as well as from standalone `applyControlCoreImageResult`.
 */
export function applyCoreImageResultInDb(
  db: CoreDb,
  { ref, settlement, target }: ControlCoreImageResult,
  nanoHost: NanoHostCoreReads | undefined,
  options?: { readonly skipNanoHostPeerCheck?: boolean | undefined },
  _decision?: DesiredStepTransition
): string {
  if (!db.sqlite.inTransaction || db.sqlite.readonly)
    throw new CoreJournalRefusal('Image result requires the Core writer transaction.');
  if (!options?.skipNanoHostPeerCheck) {
    requireCoreImageTargetForObligation(target, nanoHost);
  }
  // WB1 / DB12: Standalone `image-result` cannot settle a bound `image.acquire` step independently
  // of its open desired image object; settlement must run atomically through the Sync decision.
  if (!options?.skipNanoHostPeerCheck && !_decision) {
    const desired = readNanoHostDesiredObject(db.sqlite, target.targetId, settlement.requestId);
    if (
      desired &&
      desired.kind === 'image' &&
      desired.settledAt === null &&
      desired.want !== 'forget'
    ) {
      throw new CoreJournalRefusal(
        'Standalone image-result cannot settle an open desired image object independently of its Sync decision.'
      );
    }
  }
  const occurrence = readCoreImageAcquisitionRefByDrizzle(db, settlement.requestId);
  if (!occurrence) throw new CoreJournalRefusal('Original image invocation is unavailable.');
  if (!isDeepStrictEqual(occurrence, ref))
    throw new CoreJournalRefusal('Original image invocation conflicts.', 'image_result_conflict');
  const original = readExecutionJournalInvocation(db, ref);
  const candidate = [
    `artifact/v1:${settlement.authoredArtifactId}:${settlement.authoredArtifactVersion}:${settlement.authoredContentDigest}`,
    `image-input/v1:${settlement.inputDigest}`,
  ];
  if (
    !isDeepStrictEqual(
      original.control.authorityRefs.filter((value) =>
        value.startsWith(IMAGE_TARGET_AUTHORITY_PREFIX)
      ),
      [computeImageTargetAuthority(target)]
    ) ||
    !isDeepStrictEqual(original.control.inputRefs, candidate) ||
    !isDeepStrictEqual(original.control.target, {
      backendKind: 'nanohost',
      targetId: target.targetId,
      allocationRef: null,
    })
  )
    throw new CoreJournalRefusal(
      'Image result conflicts with its admitted candidate or target.',
      'image_result_conflict'
    );

  const digest = commandInputHash(settlement);
  const success = settlement.outcome.kind === 'success';
  const state = success ? 'completed' : 'failed';
  const late = original.state === 'unknown' && original.control.outputRefs.length === 0;
  const consumeId = `${ref.stepId}:consume`;
  if (late) {
    const receipts = readExecutionJournalLinkedInspections(db, ref)
      .map(({ inspection }) => inspection)
      .filter((inspection) => inspection.control.kind === 'consume-receipt');
    if (receipts.length > 0) {
      const receipt = receipts[0]!;
      if (
        receipts.length !== 1 ||
        receipt.ref.execution.executionId !== ref.execution.executionId ||
        receipt.ref.stepId !== consumeId ||
        receipt.state !== state ||
        receipt.control.fingerprint !== digest ||
        !isDeepStrictEqual(receipt.control.outputRefs, [digest])
      )
        throw new CoreJournalRefusal('Image result replay conflicts.', 'image_result_conflict');
      return digest;
    }
  } else if (original.state !== 'intent') {
    if (original.state !== state || !isDeepStrictEqual(original.control.outputRefs, [digest]))
      throw new CoreJournalRefusal('Image result replay conflicts.', 'image_result_conflict');
    return digest;
  }

  let root = readExecutionJournalRoot(db, ref.execution);
  const row = drizzle(db.sqlite).get<{ span_json: string }>(
    sql`SELECT span_json FROM control_execution_steps WHERE execution_id = ${ref.execution.executionId} AND step_id = ${ref.stepId}`
  );
  if (!row) throw new CoreJournalRefusal('Image acquisition step is missing.');
  let span = decodeExecutionJournalSpan(JSON.parse(row.span_json));
  const now = BigInt(Date.now()) * 1_000_000n;
  const earliestEnd = span.endTimeUnixNano ?? span.startTimeUnixNano;
  // biome-ignore lint/complexity/useMathMinMax: nanosecond clocks use bigint.
  const endedAt = now < earliestEnd ? earliestEnd : now;
  let decidingRef: ExecutionStepRef = ref;
  if (late) {
    const consumeSpan = {
      ...span,
      spanId: randomBytes(8).toString('hex'),
      parentSpanId: root.span.spanId,
      name: 'image.acquire result reconciliation',
      startTimeUnixNano: endedAt,
      endTimeUnixNano: null,
      status: { code: 'UNSET' },
      attributes: [],
      events: [],
      links: [
        {
          traceId: span.traceId,
          spanId: span.spanId,
          flags: span.flags,
          attributes: [],
          droppedAttributesCount: 0,
        },
      ],
    } as const;
    decidingRef = writeExecutionJournalIntent(db, {
      execution: { ...root, span: { ...root.span, endTimeUnixNano: null } },
      stepId: consumeId,
      parentStepId: null,
      parent: null,
      inspectedStep: ref,
      carriage: original.carriage,
      control: {
        ...original.control,
        kind: 'consume-receipt',
        target: null,
        invocationId: `${original.control.invocationId}:consume`,
        outputRefs: [],
        fingerprint: digest,
        retryPermitted: false,
        deadlineUnixNano: null,
      },
      span: consumeSpan,
    }).ref;
    span = consumeSpan;
    root = readExecutionJournalRoot(db, ref.execution);
  }
  const closes = success && !late;
  settleExecutionJournalStep(db, {
    ref: decidingRef,
    expectedExecutionRevision: root.revision,
    state,
    outputRefs: [digest],
    span: { ...span, endTimeUnixNano: endedAt, status: { code: success ? 'OK' : 'ERROR' } },
    nextPhase: closes ? 'closed' : 'closing',
    terminalCause: root.terminalCause ?? (success ? null : 'Image acquisition failed.'),
    exclusionRefs: closes ? [] : root.exclusionRefs,
  });
  return digest;
}

/** Single Core obligation hook factory used by every internal Core journal desired-object write (B-P1). */
export function buildCoreHostObligationHooksForJournal(
  db: CoreDb,
  callbacks: {
    readonly settleIdleDelete: Parameters<
      typeof createCoreHostObligationHooks
    >[1]['settleIdleDelete'];
    readonly writeInspectionStep: Parameters<
      typeof createCoreHostObligationHooks
    >[1]['writeInspectionStep'];
    readonly settleInspectionResult: Parameters<
      typeof createCoreHostObligationHooks
    >[1]['settleInspectionResult'];
  },
  hooks: CoreJournalWorkerHooks,
  nanoHost?: NanoHostCoreReads
) {
  return createCoreHostObligationHooks(db, {
    settleIdleDelete: callbacks.settleIdleDelete,
    settleImageResult: (coreDb, imageResultInput, decision?: DesiredStepTransition) =>
      applyCoreImageResultInDb(
        coreDb,
        imageResultInput,
        nanoHost,
        {
          skipNanoHostPeerCheck: true,
        },
        decision
      ),
    writeInspectionStep: callbacks.writeInspectionStep,
    settleInspectionResult: callbacks.settleInspectionResult,
    writeAllocationStep: writeExecutionJournalIntent,
    readWorkspaceLifecycle,
    readAuthoritativeReadyFacts: (targetId: string) =>
      hooks.readAuthoritativeReadyFacts(db.dataRoot, targetId),
    verifyNativeHandoffReceipt: (input) => hooks.verifyNativeHandoffReceipt(db.dataRoot, input),
  });
}

export function verifyFreshNativeIdleResident(params: {
  readonly db: CoreDb;
  readonly nativePath: string;
  readonly hooks: CoreJournalWorkerHooks;
  readonly backendId: string;
  readonly packageScope: Parameters<typeof nonClosedSandboxAttempts>[2];
  readonly sandboxBindingRef: string;
  readonly targetId: string;
  readonly originPhysicalEpoch: string;
  readonly sandboxId: string;
  readonly cleanup: boolean;
  readonly mountedWithdrawal: boolean;
  readonly hasOriginalPlacement: boolean;
  readonly refusal: boolean;
  readonly attemptId: string;
  readonly warmClose: string | null;
}): boolean {
  try {
    return params.hooks.withFreshReadOnlyNative(params.nativePath, (freshNative) => {
      const freshNanoHost = { sqlite: freshNative };
      const freshResident = drizzle(freshNative).get<{ id: string; drain: string }>(sql`
        SELECT sandbox_runtime_id AS id, drain_state AS drain FROM sandbox_runtime_records
        WHERE sandbox_binding_ref = ${params.sandboxBindingRef}
          AND runtime_target_id = ${params.targetId}
          AND origin_physical_epoch = ${params.originPhysicalEpoch}
          AND sandbox_runtime_id = ${params.sandboxId}
      `);
      if (
        !freshResident ||
        (params.cleanup && freshResident.drain !== 'draining') ||
        (params.mountedWithdrawal &&
          (!params.hasOriginalPlacement || freshResident.drain !== 'accepting')) ||
        nonClosedSandboxAttempts(
          params.db,
          params.backendId,
          params.packageScope,
          params.targetId,
          params.originPhysicalEpoch,
          freshResident.id,
          freshNanoHost
        ).some((active) => !params.refusal || active.attemptId !== params.attemptId) ||
        (!params.refusal &&
          drizzle(
            freshNative
          ).get(sql`SELECT 1 FROM harness_instance_records h WHERE h.sandbox_runtime_id = ${freshResident.id}
            AND (h.schema_version <> 1 OR h.active_turn_count <> 0
              OR (h.harness_instance_id IS NOT ${params.warmClose} AND h.operation_state NOT IN ('idle', 'settled'))
              OR EXISTS (SELECT 1 FROM harness_residency b
                WHERE b.harness_instance_id = h.harness_instance_id
                AND (b.schema_version <> 1 OR b.occupied_turn_id IS NOT NULL
                  OR b.occupied_attempt_id IS NOT NULL))) LIMIT 1`))
      ) {
        return false;
      }
      return true;
    });
  } catch {
    return false;
  }
}

export function settleIdleDeleteWithDecision(
  db: CoreDb,
  intent: ExecutionJournalIntent,
  outcome: Record<string, unknown>,
  receipt: CoreIdleDeleteReceipt,
  _decision: DesiredStepTransition,
  settleIdleDelete: Parameters<typeof createCoreHostObligationHooks>[1]['settleIdleDelete']
): void {
  settleIdleDelete(
    db,
    { ...intent, control: { ...intent.control, outputRefs: [] } },
    'failureCode' in outcome ? 'failed' : 'completed',
    commandInputHash(outcome),
    executionJournalProcessWitness(),
    receipt
  );
}

export function abandonCoreImageWithDecision(
  db: CoreDb,
  ref: ExecutionStepRef,
  accepted: boolean,
  decision: DesiredStepTransition
): void {
  abandonCoreImageJournal(db, ref, accepted, decision);
}

/** Builds the frozen worker-only desired-object and obligation bridge for Core journal handlers. */
export function createCoreJournalDesiredBridge(
  pinnedReady: HostTenureBinding | null,
  workerSyncCursorByTarget: ReadonlyMap<
    string,
    {
      readonly epoch: string;
      readonly generation: number;
      readonly seq: number;
      readonly digest: string;
      readonly replyJson: string;
    }
  >
): CoreJournalDesiredBridge {
  return Object.freeze<CoreJournalDesiredBridge>({
    applyDesiredObjectsMutation: (sqlite, rawInput, obligationHooks, observedAt) =>
      applyNanoHostDesiredObjectsMutation(
        sqlite,
        rawInput,
        obligationHooks as HostDesiredSyncObligationHooks,
        pinnedReady,
        observedAt,
        rawInput.kind === 'apply-sync'
          ? (workerSyncCursorByTarget.get(rawInput.targetId) ?? null)
          : null
      ),
    readDesiredObject: readNanoHostDesiredObject,
    reconcileOutbox: (sqlite, input, obligationHooks) =>
      reconcileNativeHandoffOutboxInTx(
        sqlite,
        input,
        obligationHooks as HostDesiredSyncObligationHooks | undefined
      ),
    buildObligationHooks: (db, writers, nanoHost, hooks) =>
      buildCoreHostObligationHooksForJournal(
        db,
        writers as Parameters<typeof buildCoreHostObligationHooksForJournal>[1],
        nanoHost,
        hooks
      ),
    applyCoreImageResult: (db, input, nanoHost, expectedTarget, decision) =>
      applyCoreImageResultInDb(
        db,
        input,
        nanoHost,
        expectedTarget as Parameters<typeof applyCoreImageResultInDb>[3],
        decision
      ),
    abandonCoreImage: abandonCoreImageWithDecision,
    settleIdleDelete: (db, intent, outcome, receipt, decision, settleIdleDelete) =>
      settleIdleDeleteWithDecision(
        db,
        intent,
        outcome,
        receipt,
        decision,
        settleIdleDelete as Parameters<typeof settleIdleDeleteWithDecision>[5]
      ),
    verifyFreshNativeIdleResident,
    evaluateRetainedExactStopForIdleDelete,
    isImageDesiredObjectAlreadyObservable,
    withdrawCancelledImageDesiredObject: (db, ref, obligationHooks) =>
      withdrawCancelledImageDesiredObject(
        db,
        ref,
        obligationHooks as HostDesiredSyncObligationHooks
      ),
    commitRetirementInspectionSettlement: (core, original, receipt, writers) =>
      commitRetirementInspectionSettlementInDb(
        core,
        original as Parameters<typeof commitRetirementInspectionSettlementInDb>[1],
        receipt as Parameters<typeof commitRetirementInspectionSettlementInDb>[2],
        writers as Parameters<typeof commitRetirementInspectionSettlementInDb>[3]
      ),
  });
}

/** Single worker-owned participant lifecycle callbacks passed to harness records. */
export const PARTICIPANT_OWNER: NanoHostParticipantOwner = Object.freeze<NanoHostParticipantOwner>({
  bindParticipant: bindIdleParticipantInTransaction,
  settleParticipantRun,
  joinParticipant: (sqlite, input) => joinSandboxParticipantInTransaction(sqlite, input),
  closeParticipant: (sqlite, input) => closeSandboxParticipantInTransaction(sqlite, input),
  withdrawP3Inspection: (sqlite, input) =>
    withdrawOrContradictP3InspectionInTransaction(sqlite, input),
  settleP3Operation: (sqlite, input) => settleP3UnknownOperationInTransaction(sqlite, input),
  beginSandboxStop: (sqlite, input) => beginSandboxStopInTransaction(sqlite, input),
  completeSandboxStop: (sqlite, input) => completeSandboxStopAtomicInTransaction(sqlite, input),
  recordTurnAdmission: (sqlite, input, participantId, timestamp) =>
    recordSandboxTurnAdmission(sqlite, input, participantId, timestamp),
  recordTurnSession: (sqlite, input) => recordSandboxTurnSession(sqlite, input),
});
