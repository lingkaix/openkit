import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { abandonCoreImageJournal } from '../runtime/core-journal-records.js';
import {
  CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
  executionJournalProcessWitness,
  writeExecutionJournalIntent,
} from '../runtime/execution-journal.js';
import type { NanoHostRuntimeTargetRecord } from '../runtime/nanohost-runtime-target-records.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import { commandInputHash } from './control-store-input.js';
import { type ControlCoreImageResult, CoreJournalRefusal } from './core-journal-codecs.js';
import {
  applyCoreImageResultInDb,
  computeImageTargetAuthority,
} from './core-journal-obligations.js';
import type { NanoHostCoreReads } from './core-write-ports.js';
import type { CoreDb } from './db.js';

const PHYSICAL_EPOCH = 'hepoch_01950000-0000-7000-8000-000000000011';
const RECEIPT_STORE_ID = '0123456789abcdef'.repeat(4);
const AUTHORED_DIGEST = `sha256:${'a'.repeat(64)}`;
const INPUT_DIGEST = `sha256:${'b'.repeat(64)}`;
const IMAGE_DIGEST_A = `sha256:${'c'.repeat(64)}`;
const IMAGE_DIGEST_B = `sha256:${'d'.repeat(64)}`;
const CONFLICTING_AUTHORED_DIGEST = `sha256:${'e'.repeat(64)}`;
const IMAGE_REFERENCE = `ghcr.io/openkit/worker@${IMAGE_DIGEST_A}`;

const DEFAULT_TARGET: ControlCoreImageResult['target'] = {
  targetId: 'host-image-refusal',
  identityId: 'host-image-refusal',
  deploymentId: 'dep-image-refusal',
  connectionGeneration: 1,
  physicalEpoch: PHYSICAL_EPOCH,
};

const DEFAULT_REF: ControlCoreImageResult['ref'] = {
  execution: { owner: { kind: 'server' }, executionId: 'exec-image-refusal-1' },
  stepId: 'step-image-refusal-1',
};

function makeNanoHostReads(target: ControlCoreImageResult['target']): NanoHostCoreReads {
  const targetRecord: NanoHostRuntimeTargetRecord = {
    targetId: target.targetId,
    identityId: target.identityId,
    deploymentId: target.deploymentId,
    connectionGeneration: target.connectionGeneration,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch: target.physicalEpoch,
    receiptStoreId: RECEIPT_STORE_ID,
    observedAt: '2026-12-16T00:00:00.000Z',
    slotCount: 2,
  };
  return {
    readTarget: (targetId) => ({
      state: 'ready',
      value: targetId === targetRecord.targetId ? targetRecord : null,
    }),
    readBackendSession: () => ({ state: 'ready', value: null }),
    readCreator: () => ({ state: 'ready', value: null }),
    readOriginalStop: () => ({ state: 'ready', value: null }),
    readResident: () => ({ state: 'ready', value: null }),
    listDrainingResidents: () => ({ state: 'ready', value: { bindings: [], next: null } }),
  };
}

function makeImageResult(
  overrides: {
    readonly ref?: ControlCoreImageResult['ref'];
    readonly requestId?: string;
    readonly authoredContentDigest?: string;
    readonly outcome?: ControlCoreImageResult['settlement']['outcome'];
    readonly target?: ControlCoreImageResult['target'];
  } = {}
): ControlCoreImageResult {
  return {
    kind: 'image-result',
    ref: overrides.ref ?? DEFAULT_REF,
    target: overrides.target ?? DEFAULT_TARGET,
    settlement: {
      authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
      authoredArtifactVersion: 1,
      authoredContentDigest: overrides.authoredContentDigest ?? AUTHORED_DIGEST,
      inputDigest: INPUT_DIGEST,
      requestId: overrides.requestId ?? '1'.repeat(64),
      operation: 'image.acquire',
      outcome: overrides.outcome ?? { kind: 'success', imageDigest: IMAGE_DIGEST_A },
    },
  };
}

function admitImageIntent(
  db: CoreDb,
  input: {
    readonly ref: ControlCoreImageResult['ref'];
    readonly requestId: string;
    readonly target: ControlCoreImageResult['target'];
  }
): void {
  const inputRefs = [
    `artifact/v1:ar_00000000-0000-7ce7-b2d8-9d02176fb5b5:1:${AUTHORED_DIGEST}`,
    `image-input/v1:${INPUT_DIGEST}`,
  ];
  const fingerprint = commandInputHash({
    candidate: {
      authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
      authoredArtifactVersion: 1,
      authoredContentDigest: AUTHORED_DIGEST,
      inputDigest: INPUT_DIGEST,
    },
    input: { imageReference: IMAGE_REFERENCE },
  });
  const startTimeUnixNano = BigInt(Date.now()) * 1_000_000n;
  const traceId = randomBytes(16).toString('hex');
  const rootSpanId = randomBytes(8).toString('hex');
  const stepSpanId = randomBytes(8).toString('hex');
  const baseSpan = {
    traceId,
    flags: 0,
    kind: 'INTERNAL' as const,
    startTimeUnixNano,
    endTimeUnixNano: null,
    status: { code: 'UNSET' as const },
    attributes: [],
    droppedAttributesCount: 0,
    events: [],
    droppedEventsCount: 0,
    links: [],
    droppedLinksCount: 0,
    instrumentationScope: {
      name: 'openkit.execution',
      version: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
      attributes: [],
      droppedAttributesCount: 0,
    },
    resource: { attributes: [], droppedAttributesCount: 0 },
  };
  const actorId = ensureLocalUser(db);
  const workId = `work-${input.requestId.slice(0, 8)}`;
  const bindingRef = `image-target:${input.target.targetId}:${input.target.physicalEpoch}`;
  db.sqlite
    .transaction(() => {
      writeExecutionJournalIntent(
        db,
        {
          execution: {
            ref: input.ref.execution,
            definitionVersion: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
            workId,
            fingerprint,
            exclusionRefs: [
              `native-image-invocation/v1:${input.ref.execution.executionId}:${input.ref.stepId}`,
            ],
            span: { ...baseSpan, spanId: rootSpanId, name: 'Core image preparation' },
          },
          stepId: input.ref.stepId,
          parentStepId: null,
          parent: null,
          inspectedStep: null,
          carriage: {
            operation: 'image.acquire',
            requestId: input.requestId,
            sequence: null,
            bindingRef,
            imageReference: IMAGE_REFERENCE,
          },
          control: {
            definitionVersion: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
            kind: 'resolve-setup',
            target: {
              backendKind: 'nanohost',
              targetId: input.target.targetId,
              allocationRef: null,
            },
            workId,
            operationId: null,
            attemptId: null,
            invocationId: `inv-${input.requestId.slice(0, 8)}`,
            actor: { kind: 'user', id: actorId },
            inputRefs,
            outputRefs: [],
            fingerprint,
            permittingDecisionRef: null,
            authorityRefs: [
              `turn/v1:${workId}`,
              bindingRef,
              computeImageTargetAuthority(input.target),
            ],
            retryDeclarationRef: CORE_IMAGE_ACQUIRE_EXECUTION_DEFINITION,
            retryPermitted: false,
            deadlineUnixNano: startTimeUnixNano + 900_000_000_000n,
            physicalFenceRefs: [],
          },
          span: {
            ...baseSpan,
            spanId: stepSpanId,
            parentSpanId: rootSpanId,
            name: 'image.acquire',
          },
        },
        executionJournalProcessWitness()
      );
    })
    .immediate();
}

function openFixture() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-core-journal-image-refusals-'));
  const db = createTestCoreDb(root);
  onTestFinished(() => {
    closeTestCoreDb(db);
    rmSync(root, { recursive: true, force: true });
  });
  return { db, nanoHost: makeNanoHostReads(DEFAULT_TARGET) };
}

function expectCoreJournalRefusal(
  action: () => unknown,
  expectedMessage: string,
  expectedReasonCode?: CoreJournalRefusal['reasonCode']
): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CoreJournalRefusal);
  const refusal = caught as CoreJournalRefusal;
  expect(refusal.message).toBe(expectedMessage);
  expect(refusal.reasonCode).toBe(expectedReasonCode);
}

describe('applyCoreImageResultInDb refusal witnesses', () => {
  it('refuses an image result outside the Core writer transaction', () => {
    const { db, nanoHost } = openFixture();
    expectCoreJournalRefusal(
      () => applyCoreImageResultInDb(db, makeImageResult(), nanoHost),
      'Image result requires the Core writer transaction.'
    );
  });

  it('refuses an image result when the original image invocation is missing', () => {
    const { db, nanoHost } = openFixture();
    expectCoreJournalRefusal(
      () =>
        db.sqlite
          .transaction(() => applyCoreImageResultInDb(db, makeImageResult(), nanoHost))
          .immediate(),
      'Original image invocation is unavailable.'
    );
  });

  it('refuses an image result when the execution step ref conflicts with the original invocation', () => {
    const { db, nanoHost } = openFixture();
    const requestId = '2'.repeat(64);
    admitImageIntent(db, { ref: DEFAULT_REF, requestId, target: DEFAULT_TARGET });
    const conflictingRef: ControlCoreImageResult['ref'] = {
      execution: { owner: { kind: 'server' }, executionId: 'exec-image-refusal-other' },
      stepId: 'step-image-refusal-other',
    };
    expectCoreJournalRefusal(
      () =>
        db.sqlite
          .transaction(() =>
            applyCoreImageResultInDb(
              db,
              makeImageResult({ ref: conflictingRef, requestId }),
              nanoHost
            )
          )
          .immediate(),
      'Original image invocation conflicts.',
      'image_result_conflict'
    );
  });

  it('refuses an image result whose candidate or target conflicts with the admitted intent', () => {
    const { db, nanoHost } = openFixture();
    const requestId = '3'.repeat(64);
    admitImageIntent(db, { ref: DEFAULT_REF, requestId, target: DEFAULT_TARGET });
    expectCoreJournalRefusal(
      () =>
        db.sqlite
          .transaction(() =>
            applyCoreImageResultInDb(
              db,
              makeImageResult({
                requestId,
                authoredContentDigest: CONFLICTING_AUTHORED_DIGEST,
              }),
              nanoHost
            )
          )
          .immediate(),
      'Image result conflicts with its admitted candidate or target.',
      'image_result_conflict'
    );
  });

  it('refuses a conflicting late image result replay after a consume-receipt is already recorded', () => {
    const { db, nanoHost } = openFixture();
    const requestId = '4'.repeat(64);
    admitImageIntent(db, { ref: DEFAULT_REF, requestId, target: DEFAULT_TARGET });
    db.sqlite.transaction(() => abandonCoreImageJournal(db, DEFAULT_REF, true)).immediate();

    const firstDigest = db.sqlite
      .transaction(() =>
        applyCoreImageResultInDb(
          db,
          makeImageResult({
            requestId,
            outcome: { kind: 'success', imageDigest: IMAGE_DIGEST_A },
          }),
          nanoHost
        )
      )
      .immediate();
    expect(firstDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    expectCoreJournalRefusal(
      () =>
        db.sqlite
          .transaction(() =>
            applyCoreImageResultInDb(
              db,
              makeImageResult({
                requestId,
                outcome: { kind: 'success', imageDigest: IMAGE_DIGEST_B },
              }),
              nanoHost
            )
          )
          .immediate(),
      'Image result replay conflicts.',
      'image_result_conflict'
    );
  });

  it('refuses a conflicting direct image result replay after the original step is already settled', () => {
    const { db, nanoHost } = openFixture();
    const requestId = '5'.repeat(64);
    admitImageIntent(db, { ref: DEFAULT_REF, requestId, target: DEFAULT_TARGET });

    const firstDigest = db.sqlite
      .transaction(() =>
        applyCoreImageResultInDb(
          db,
          makeImageResult({
            requestId,
            outcome: { kind: 'success', imageDigest: IMAGE_DIGEST_A },
          }),
          nanoHost
        )
      )
      .immediate();
    expect(firstDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    expectCoreJournalRefusal(
      () =>
        db.sqlite
          .transaction(() =>
            applyCoreImageResultInDb(
              db,
              makeImageResult({
                requestId,
                outcome: { kind: 'failure', failureCode: 'effect_failed' },
              }),
              nanoHost
            )
          )
          .immediate(),
      'Image result replay conflicts.',
      'image_result_conflict'
    );
  });
});
