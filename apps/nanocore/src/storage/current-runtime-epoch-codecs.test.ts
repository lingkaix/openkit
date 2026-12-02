import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId, canonicalIdentifierName } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it, vi } from 'vitest';
import {
  WorkerStoragePlacementInputSchema,
  WorkerStoragePlacementRecordSchema,
} from '../runtime/worker-storage-binding-records.js';
import {
  insertNanoHostEpochFenceReservation,
  readNanoHostEpochFenceRecord,
  vaultEpochFenceOccurrence,
  vaultEpochMayAuthorizeWriter,
  writeNanoHostEpochFenceReceipt,
} from './command-request-records.js';
import {
  CONTROL_WORKER_VERSION,
  isControlWorkerReply,
  isControlWorkerRequest,
} from './control-store-worker-protocol.js';
import {
  ControlCoreImageResultSchema,
  ControlCoreJournalInputSchema,
  ControlNanoHostOrphanRetirementInputSchema,
  ControlNanoHostTerminalReleaseInputSchema,
} from './core-journal-codecs.js';
import { openCoreDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { ControlHarnessLifecycleInputSchema } from './harness-lifecycle-codecs.js';
import { applyMigrations } from './migrate.js';
import { NanoHostEpochPlacementSchema } from './nanohost-epoch-invalidation-codecs.js';
import {
  applyNanoHostRuntimeTargetMutation,
  inspectNanoHostRuntimeTargetTransition,
  prepareNanoHostRuntimeTargetTransition,
} from './nanohost-epoch-invalidation-native.js';
import {
  NanoHostEpochKernelInputSchema,
  NanoHostEpochKernelReplySchema,
} from './nanohost-epoch-kernel-codecs.js';
import {
  NanoHostCleanupOccurrenceSchema,
  NanoHostUnenqueuedTurnStartSchema,
} from './nanohost-recovery-native.js';
import { ControlRuntimeTargetResultSchema } from './runtime-target-codecs.js';
import { storageReceipt, storageRequestId } from './storage-owner.js';
import {
  ControlVaultInputSchema,
  HarnessLoginContextSchema,
  HarnessLoginRemovalSchema,
  VaultCredentialWriterSchema,
} from './vault-native-codecs.js';
import { ControlBackendSessionResultSchema } from './worker-backend-session-codecs.js';

vi.mock('node:worker_threads', async (load) => ({
  ...(await load<typeof import('node:worker_threads')>()),
  isMainThread: false,
}));

const liveEpoch = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';
const digest = 'a'.repeat(64);
const now = '2026-11-21T00:00:00.000Z';
const uuid = '019af584-8888-7abc-8123-bbbbbbbbbbbb';
const sha256Digest = `sha256:${digest}`;
const invalidLiveEpochs = [
  '',
  'pre-witness',
  digest,
  liveEpoch.toUpperCase(),
  liveEpoch.replace('-7abc-', '-4abc-'),
  `${liveEpoch}\n`,
] as const;
const invalidStoredEpochs = [
  '',
  digest,
  liveEpoch.toUpperCase(),
  liveEpoch.replace('-7abc-', '-4abc-'),
  `${liveEpoch}\n`,
] as const;

const idleIntent = ControlCoreJournalInputSchema.options.find(
  (option) => option.shape.kind.value === 'idle-intent'
);
if (!idleIntent || !('originPhysicalEpoch' in idleIntent.shape)) {
  throw new Error('Missing current idle-intent stored-origin decoder.');
}
const idleOriginSchema = idleIntent.shape.originPhysicalEpoch;

/** Supplies an otherwise valid target tuple at each private decoder boundary. */
function target(physicalEpoch: string) {
  return {
    targetId: 'target',
    identityId: 'host',
    deploymentId: 'deployment',
    connectionGeneration: 1,
    physicalEpoch,
  };
}

/** Supplies one runtime target result payload for readiness and epoch pairing checks. */
function runtimeTargetResult(ready: boolean, physicalEpoch: string | null) {
  return {
    targetId: 'target',
    identityId: 'host',
    deploymentId: 'deployment',
    connectionGeneration: 1,
    predecessorFenced: ready,
    ready,
    freshEmpty: ready,
    physicalEpoch,
    observedAt: now,
    slotCount: 1 as const,
  };
}

/** Supplies one epoch invalidation intent with the chosen physical epoch. */
function epochIntent(physicalEpoch: string) {
  return {
    deploymentId: 'deployment',
    sourceOwner: 'nanohost' as const,
    verb: 'fence-vault-epoch' as const,
    occurrenceKey: 'fence-occurrence',
    requestId: uuid,
    expectedGeneration: '1',
    inputDigest: digest,
    target: {
      runtimeTargetId: 'target',
      physicalEpoch,
      holderReceiptIds: ['holder-1'],
    },
  };
}

/** Wraps one epoch-kernel input into a private worker request frame. */
function epochKernelRequest(input: unknown) {
  return {
    version: CONTROL_WORKER_VERSION,
    id: 1,
    operation: 'nanohost-epoch-kernel',
    database: '/tmp/core.sqlite',
    openingRequestId: 1,
    input,
  };
}

/** Wraps one worker result into a private worker reply frame. */
function workerReply(operation: string, result: unknown) {
  return {
    version: CONTROL_WORKER_VERSION,
    id: 1,
    status: 'ok',
    operation,
    result,
  };
}

/** Supplies one valid runtime.create harness lifecycle command for epoch checks. */
function runtimeCreateInput(originPhysicalEpoch: string) {
  return {
    kind: 'runtime.create' as const,
    adapterId: 'codex',
    adapterVersion: '1.0.0',
    harnessBindingRef: 'harness-binding',
    harnessCompatibilityKey: digest,
    harnessInstanceId: 'harness-1',
    imageDigest: sha256Digest,
    originPhysicalEpoch,
    sandboxBindingRef: 'sandbox-binding',
    sandboxCompatibilityKey: digest,
    sandboxIntegrationBindingRef: 'integration-binding',
    sandboxRuntimeId: 'sandbox-1',
    runtimeTargetId: 'target',
    timestamp: now,
  };
}

/** Supplies one valid sandbox.claim-idle-drain command for stored-origin checks. */
function idleSandboxDrainInput(originPhysicalEpoch: string) {
  return {
    kind: 'sandbox.claim-idle-drain' as const,
    sandboxRuntimeId: 'sandbox-1',
    sandboxBindingRef: 'sandbox-binding',
    sandboxCompatibilityKey: digest,
    runtimeTargetId: 'target',
    originPhysicalEpoch,
    physicalAbsent: true,
    timestamp: now,
    incoming: {
      workspaceId: 'ws-1',
      threadId: 'th-1',
      turnId: 'tu-1',
      packageSnapshotId: 'snap-1',
      backendId: 'nanohost',
    },
    bindings: [],
  };
}

/** Wraps one Vault reference-writer delegation command for live-epoch checks. */
function vaultWriterDelegateInput(physicalEpoch: string) {
  return {
    kind: 'reference-writer' as const,
    record: {
      action: 'delegate' as const,
      referenceId: allocateEntityId('vault'),
      receiptId: 'holder-1',
      expectedVersion: 1,
      expectedGeneration: 0,
      placement: {
        deploymentId: 'deployment',
        runtimeTargetId: 'target',
        physicalEpoch,
        generation: '1',
      },
      now,
    },
  };
}

it.each([
  [
    'ready target result',
    (physicalEpoch: string) =>
      ControlRuntimeTargetResultSchema.safeParse(runtimeTargetResult(true, physicalEpoch)).success,
  ],
  [
    'worker reply ready target result',
    (physicalEpoch: string) =>
      isControlWorkerReply(workerReply('runtime-target', runtimeTargetResult(true, physicalEpoch))),
  ],
  [
    'image target',
    (physicalEpoch: string) =>
      ControlCoreImageResultSchema.shape.target.safeParse(target(physicalEpoch)).success,
  ],
  [
    'image intent target',
    (physicalEpoch: string) =>
      ControlCoreJournalInputSchema.safeParse({
        kind: 'image-intent',
        intentJson: '{}',
        processWitness: 'process',
        target: target(physicalEpoch),
      }).success,
  ],
  [
    'orphan retirement target',
    (physicalEpoch: string) =>
      ControlNanoHostOrphanRetirementInputSchema.shape.target.safeParse(target(physicalEpoch))
        .success,
  ],
  [
    'terminal release target',
    (physicalEpoch: string) =>
      ControlNanoHostTerminalReleaseInputSchema.shape.target.safeParse(target(physicalEpoch))
        .success,
  ],
  [
    'sandbox release refusal target',
    (physicalEpoch: string) =>
      ControlCoreJournalInputSchema.safeParse({
        kind: 'sandbox-release-refusal',
        sandboxBindingRef: 'sandbox-binding',
        integrationBindingRef: 'integration-binding',
        target: target(physicalEpoch),
      }).success,
  ],
  [
    'epoch invalidation placement',
    (physicalEpoch: string) =>
      NanoHostEpochPlacementSchema.safeParse({
        deploymentId: 'deployment',
        runtimeTargetId: 'target',
        physicalEpoch,
        generation: '1',
      }).success,
  ],
  [
    'epoch-kernel reserve input',
    (physicalEpoch: string) =>
      isControlWorkerRequest(
        epochKernelRequest({
          kind: 'reserve',
          placement: {
            deploymentId: 'deployment',
            runtimeTargetId: 'target',
            physicalEpoch,
            generation: '1',
          },
          ownerIdentity: '1:1',
        })
      ),
  ],
  [
    'epoch-kernel fence input',
    (physicalEpoch: string) =>
      isControlWorkerRequest(
        epochKernelRequest({
          kind: 'fence',
          intent: epochIntent(physicalEpoch),
          ownerIdentity: '1:1',
        })
      ),
  ],
  [
    'epoch-kernel inspect input',
    (physicalEpoch: string) =>
      isControlWorkerRequest(
        epochKernelRequest({
          kind: 'inspect',
          intent: epochIntent(physicalEpoch),
        })
      ),
  ],
  [
    'epoch-kernel reserve settled reply',
    (physicalEpoch: string) =>
      isControlWorkerReply(
        workerReply('nanohost-epoch-kernel', {
          kind: 'reserve',
          value: { state: 'settled', receipt: epochIntent(physicalEpoch) },
        })
      ),
  ],
  [
    'epoch-kernel fence applied reply',
    (physicalEpoch: string) =>
      isControlWorkerReply(
        workerReply('nanohost-epoch-kernel', {
          kind: 'fence',
          value: {
            state: 'settled',
            receipt: {
              disposition: 'applied',
              intent: epochIntent(physicalEpoch),
              receiptDigest: digest,
              result: { fencedHolderReceiptIds: ['holder-1'] },
            },
          },
        })
      ),
  ],
  [
    'epoch-kernel fence refused reply',
    (physicalEpoch: string) =>
      isControlWorkerReply(
        workerReply('nanohost-epoch-kernel', {
          kind: 'fence',
          value: {
            state: 'settled',
            receipt: {
              disposition: 'refused',
              intent: epochIntent(physicalEpoch),
              receiptDigest: digest,
              reason: 'conflict',
            },
          },
        })
      ),
  ],
  [
    'epoch-kernel inspect applied reply',
    (physicalEpoch: string) =>
      isControlWorkerReply(
        workerReply('nanohost-epoch-kernel', {
          kind: 'inspect',
          value: {
            state: 'settled',
            receipt: {
              disposition: 'applied',
              intent: epochIntent(physicalEpoch),
              receiptDigest: digest,
              result: { fencedHolderReceiptIds: ['holder-1'] },
            },
          },
        })
      ),
  ],
  [
    'epoch-kernel inspect refused reply',
    (physicalEpoch: string) =>
      NanoHostEpochKernelReplySchema.safeParse({
        kind: 'inspect',
        value: {
          state: 'settled',
          receipt: {
            disposition: 'refused',
            intent: epochIntent(physicalEpoch),
            receiptDigest: digest,
            reason: 'conflict',
          },
        },
      }).success,
  ],
  [
    'harness runtime.create input',
    (physicalEpoch: string) =>
      ControlHarnessLifecycleInputSchema.safeParse(runtimeCreateInput(physicalEpoch)).success,
  ],
  [
    'harness idle-capture drain input',
    (physicalEpoch: string) =>
      ControlHarnessLifecycleInputSchema.safeParse({
        kind: 'harness.claim-idle-capture-drain',
        harnessBindingRef: 'harness-binding',
        harnessInstanceId: 'harness-1',
        agentSessionId: 'as-1',
        agentSessionRuntimeBindingId: 'binding-1',
        attemptId: 'attempt-1',
        sandboxBindingRef: 'sandbox-binding',
        originPhysicalEpoch: physicalEpoch,
      }).success,
  ],
  [
    'recovery cleanup occurrence',
    (physicalEpoch: string) =>
      NanoHostCleanupOccurrenceSchema.safeParse({
        ...target(physicalEpoch),
        firstOperation: 'bridge.close',
        firstRequestId: digest,
        deleteRequestId: digest,
      }).success,
  ],
  [
    'recovery unenqueued turn start',
    (physicalEpoch: string) =>
      NanoHostUnenqueuedTurnStartSchema.safeParse({
        operationId: 'op-1',
        requestId: null,
        runtimeBindingId: 'binding-1',
        harnessInstanceId: 'harness-1',
        connectionGeneration: 1,
        physicalEpoch,
        refusedAt: now,
      }).success,
  ],
  [
    'vault reference-writer command',
    (physicalEpoch: string) =>
      ControlVaultInputSchema.safeParse(vaultWriterDelegateInput(physicalEpoch)).success,
  ],
  [
    'worker request vault reference-writer',
    (physicalEpoch: string) =>
      isControlWorkerRequest({
        version: CONTROL_WORKER_VERSION,
        id: 1,
        operation: 'vault',
        database: '/tmp/core.sqlite',
        input: vaultWriterDelegateInput(physicalEpoch),
      }),
  ],
  [
    'vault login context',
    (physicalEpoch: string) =>
      HarnessLoginContextSchema.safeParse({
        workspaceId: 'ws-1',
        threadId: 'th-1',
        agentSessionId: 'as-1',
        agentSessionRuntimeBindingId: 'binding-1',
        packageSnapshotId: 'snap-1',
        turnId: 'tu-1',
        leaseId: 'lease-1',
        turnSequence: 0,
        runtimeTargetId: 'target',
        physicalEpoch,
        connectionGeneration: 1,
      }).success,
  ],
  [
    'vault login removal',
    (physicalEpoch: string) =>
      HarnessLoginRemovalSchema.safeParse({
        workspaceId: 'ws-1',
        threadId: 'th-1',
        agentSessionId: 'as-1',
        agentSessionRuntimeBindingId: 'binding-1',
        harnessInstanceId: 'harness-1',
        runtimeTargetId: 'target',
        physicalEpoch,
        connectionGeneration: 1,
        deadline: now,
        operationId: digest,
        sequence: 1,
        completedAt: now,
        expectedReferenceId: null,
      }).success,
  ],
  [
    'worker storage placement input',
    (physicalEpoch: string) =>
      WorkerStoragePlacementInputSchema.safeParse({
        target: {
          identityId: 'host',
          deploymentId: 'deployment',
          connectionGeneration: 1,
          originHostEpochId: physicalEpoch,
        },
        createAttemptId: allocateEntityId('attempt'),
        createOperationId: 'op-1',
        createPayloadDigest: sha256Digest,
        createPrincipalRef: 'principal-1',
        createDeadline: now,
        providerGatewayRef: 'gw-1',
        providerWorkspace: 'ws-1',
        providerMappingVersion: 1,
        providerRequestUuid: uuid,
        projection: {
          sandboxBindingRef: 'sandbox-binding',
          sandboxIntegrationBindingRef: 'integration-binding',
          sandboxCompatibilityKey: sha256Digest,
          imageDigest: sha256Digest,
          environmentClass: 'default',
          maxOpenSessions: 2,
          maxHarnesses: 2,
          maxActiveTurns: 1,
        },
      }).success,
  ],
  [
    'worker storage placement record',
    (physicalEpoch: string) =>
      WorkerStoragePlacementRecordSchema.safeParse({
        schemaVersion: 1,
        sandboxRuntimeId: allocateEntityId('sbxi'),
        runtimeTargetId: 'target',
        originHostEpochId: physicalEpoch,
        storageRef: allocateEntityId('wst'),
        writerGeneration: 1,
        providerGatewayRef: 'gw-1',
        providerWorkspace: 'ws-1',
        providerAddress: 'nh-aaaaaaaaaaaaaaaa',
        providerMappingVersion: 1,
        createAttemptId: allocateEntityId('attempt'),
        createOperationId: 'op-1',
        createPayloadDigest: sha256Digest,
        createPrincipalRef: 'principal-1',
        createDeadline: now,
        providerRequestUuid: uuid,
        providerNativeId: null,
        releaseProofRef: null,
      }).success,
  ],
] as const)('requires a canonical live epoch at the %s decoder', (_name, accepts) => {
  expect(accepts(liveEpoch)).toBe(true);
  expect(accepts(allocateEntityId('hepoch'))).toBe(true);
  for (const invalid of invalidLiveEpochs) {
    expect(accepts(invalid), JSON.stringify(invalid)).toBe(false);
  }
});

it('keeps epoch-kernel input schema aligned with worker request validation', () => {
  expect(
    NanoHostEpochKernelInputSchema.safeParse({
      kind: 'fence',
      intent: epochIntent(liveEpoch),
      ownerIdentity: '1:1',
    }).success
  ).toBe(true);
  for (const invalid of ['pre-witness', digest] as const) {
    expect(
      NanoHostEpochKernelInputSchema.safeParse({
        kind: 'fence',
        intent: epochIntent(invalid),
        ownerIdentity: '1:1',
      }).success
    ).toBe(false);
    expect(
      NanoHostEpochKernelInputSchema.safeParse({
        kind: 'inspect',
        intent: epochIntent(invalid),
      }).success
    ).toBe(false);
  }
});

it('enforces readiness and epoch pairing across target result decoders and worker replies', () => {
  const unwrapped = ControlRuntimeTargetResultSchema.unwrap();
  const strictTarget = unwrapped.strict();
  const cases: readonly [string, boolean, string | null, boolean][] = [
    ['ready with canonical epoch', true, liveEpoch, true],
    ['ready with null epoch', true, null, false],
    ['unready with canonical epoch', false, liveEpoch, false],
    ['unready with null epoch', false, null, true],
    ['ready with cold marker', true, 'pre-witness', false],
    ['ready with 64-hex digest', true, digest, false],
    ['unready with cold marker', false, 'pre-witness', false],
    ['unready with 64-hex digest', false, digest, false],
  ];
  for (const [label, ready, physicalEpoch, expected] of cases) {
    const candidate = runtimeTargetResult(ready, physicalEpoch);
    expect(ControlRuntimeTargetResultSchema.safeParse(candidate).success, label).toBe(expected);
    expect(unwrapped.safeParse(candidate).success, label).toBe(expected);
    expect(strictTarget.safeParse(candidate).success, label).toBe(expected);
    expect(isControlWorkerReply(workerReply('runtime-target', candidate)), label).toBe(expected);
  }
  expect(ControlRuntimeTargetResultSchema.safeParse(null).success).toBe(true);
  expect(isControlWorkerReply(workerReply('runtime-target', null))).toBe(true);
  expect(strictTarget.safeParse({ ...runtimeTargetResult(false, null), extra: true }).success).toBe(
    false
  );
});

it('rejects contradictory or malformed replayed transition results from retained target state', () => {
  const sqlite = new Database(':memory:');
  try {
    migrate(drizzle(sqlite), {
      migrationsFolder: fileURLToPath(
        new URL('../../drizzle/extensions/nanohost/', import.meta.url)
      ),
    });
    const identity = {
      targetId: 'target',
      identityId: 'host',
      deploymentId: 'deployment',
      observedAt: now,
    };
    const allocation = prepareNanoHostRuntimeTargetTransition(
      sqlite,
      { kind: 'allocate', ...identity },
      'occ-1'
    );
    for (const valid of [runtimeTargetResult(false, null), runtimeTargetResult(true, liveEpoch)]) {
      const transition = valid.ready
        ? prepareNanoHostRuntimeTargetTransition(
            sqlite,
            {
              kind: 'ready',
              ...identity,
              connectionGeneration: valid.connectionGeneration,
              predecessorFenced: true,
              ready: true,
              freshEmpty: true,
              physicalEpoch: liveEpoch,
            },
            'occ-2'
          )
        : allocation;
      sqlite.transaction(() => applyNanoHostRuntimeTargetMutation(sqlite, transition))();
      expect(inspectNanoHostRuntimeTargetTransition(sqlite, transition)).toEqual({
        state: 'ready',
        value: { state: 'committed', result: valid },
      });
    }

    const transition = allocation;
    const originalDigest = sha256CanonicalJson(transition);
    for (const invalid of [
      runtimeTargetResult(true, null),
      runtimeTargetResult(false, liveEpoch),
      runtimeTargetResult(true, 'pre-witness'),
      runtimeTargetResult(true, digest),
    ]) {
      // RAW-SQL(corruption): invalid target replay result; the transition writer emits only coherent readiness.
      sqlite
        .prepare('UPDATE nanohost_runtime_targets SET vault_epoch_fence_json=? WHERE target_id=?')
        .run(
          JSON.stringify({
            schemaVersion: 1,
            placement: null,
            intent: null,
            receipt: null,
            lastTransition: {
              occurrenceId: transition.occurrenceId,
              originalDigest,
              result: invalid,
            },
          }),
          'target'
        );
      expect(() => inspectNanoHostRuntimeTargetTransition(sqlite, transition)).toThrow();
    }
  } finally {
    sqlite.close();
  }
});

it('keeps retained VaultCredentialWriterSchema readable while rejecting invalid retained fence epochs in Core authorization', () => {
  for (const retainedEpoch of ['pre-witness', digest, liveEpoch] as const) {
    expect(
      VaultCredentialWriterSchema.safeParse({
        generation: 1,
        mode: 'gateway',
        holder: 'holder-1',
        placement: {
          deploymentId: 'deployment',
          runtimeTargetId: 'target',
          physicalEpoch: retainedEpoch,
          generation: '1',
        },
        state: 'pending',
      }).success,
      retainedEpoch
    ).toBe(true);
  }

  const secondEpoch = 'hepoch_019af584-8888-7abc-8123-cccccccccccc';
  const root = mkdtempSync(join(tmpdir(), 'openkit-epoch-auth-reader-'));
  const db = openCoreDb(root);
  try {
    applyMigrations(db);
    const deploymentId = readDataRootLayoutMarker(root).deploymentId;
    const canonicalPlacement = {
      deploymentId,
      runtimeTargetId: 'target',
      physicalEpoch: secondEpoch,
      generation: '2',
    };
    for (const invalid of ['pre-witness', digest] as const) {
      expect(
        vaultEpochMayAuthorizeWriter(db, { ...canonicalPlacement, physicalEpoch: invalid }),
        invalid
      ).toBe(false);
    }

    const fenceIntent = (physicalEpoch: string) => {
      const placement = {
        deploymentId,
        runtimeTargetId: 'target',
        physicalEpoch,
        generation: '1',
      };
      const occurrence = vaultEpochFenceOccurrence(placement);
      const fenceTarget = {
        runtimeTargetId: placement.runtimeTargetId,
        physicalEpoch,
        holderReceiptIds: [],
      };
      return {
        ...occurrence,
        requestId: storageRequestId(occurrence),
        expectedGeneration: placement.generation,
        inputDigest: sha256CanonicalJson(fenceTarget),
        target: fenceTarget,
      };
    };

    const seedFence = (physicalEpoch: string, settled: boolean) => {
      const intent = fenceIntent(physicalEpoch);
      const payload = settled
        ? storageReceipt(intent, { disposition: 'applied', result: { fencedHolderReceiptIds: [] } })
        : { state: 'reserved', intent };
      // RAW-SQL(corruption): invalid physical epoch in a fence receipt; the Core receipt writer refuses it.
      db.sqlite
        .prepare(`INSERT INTO idempotency_requests
          (schema_version, request_key, command_name, request_id, scope_json, input_hash,
           response_kind, response_id, response_json, created_at, expires_at)
          VALUES (1, ?, 'fence-vault-epoch', ?, '{"coreId":"server"}', ?, 'storage-receipt', ?, ?, ?, NULL)`)
        .run(
          intent.requestId,
          intent.requestId,
          intent.inputDigest,
          intent.target.runtimeTargetId,
          canonicalIdentifierName(payload),
          now
        );
      return intent.requestId;
    };

    /** Discards each case so its receipt cannot affect the next authorization decision. */
    function probe(read: () => void) {
      db.sqlite.exec('SAVEPOINT receipt_probe');
      try {
        read();
      } finally {
        db.sqlite.exec('ROLLBACK TO receipt_probe');
        db.sqlite.exec('RELEASE receipt_probe');
      }
    }

    for (const settled of [false, true] as const) {
      for (const invalid of ['pre-witness', digest] as const)
        probe(() => {
          const requestId = seedFence(invalid, settled);
          expect(readNanoHostEpochFenceRecord(db, requestId), `${invalid}:${settled}`).toEqual({
            state: 'unknown',
          });
          expect(
            vaultEpochMayAuthorizeWriter(db, canonicalPlacement),
            `${invalid}:${settled}`
          ).toBe(false);
        });
      probe(() => {
        const intent = fenceIntent(liveEpoch);
        insertNanoHostEpochFenceReservation(db, intent);
        if (settled) writeNanoHostEpochFenceReceipt(db, intent);
        const validRequestId = intent.requestId;
        expect(readNanoHostEpochFenceRecord(db, validRequestId).state).toBe(
          settled ? 'settled' : 'reserved'
        );
        expect(
          vaultEpochMayAuthorizeWriter(db, { ...canonicalPlacement, physicalEpoch: liveEpoch })
        ).toBe(false);
        expect(vaultEpochMayAuthorizeWriter(db, canonicalPlacement)).toBe(true);
      });
    }
  } finally {
    db.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  [
    'backend session result',
    (originPhysicalEpoch: string) =>
      ControlBackendSessionResultSchema.shape.originPhysicalEpoch.safeParse(originPhysicalEpoch)
        .success,
  ],
  [
    'idle intent',
    (originPhysicalEpoch: string) => idleOriginSchema.safeParse(originPhysicalEpoch).success,
  ],
  [
    'harness sandbox.claim-idle-drain',
    (originPhysicalEpoch: string) =>
      ControlHarnessLifecycleInputSchema.safeParse(idleSandboxDrainInput(originPhysicalEpoch))
        .success,
  ],
  [
    'harness sandbox.drain',
    (originPhysicalEpoch: string) =>
      ControlHarnessLifecycleInputSchema.safeParse({
        kind: 'sandbox.drain',
        sandboxBindingRef: 'sandbox-binding',
        originPhysicalEpoch,
      }).success,
  ],
] as const)(
  'allows cold provenance only as a %s stored origin and rejects legacy digests',
  (_name, accepts) => {
    expect(accepts(liveEpoch)).toBe(true);
    expect(accepts(allocateEntityId('hepoch'))).toBe(true);
    expect(accepts('pre-witness')).toBe(true);
    for (const invalid of invalidStoredEpochs) {
      expect(accepts(invalid), JSON.stringify(invalid)).toBe(false);
    }
  }
);
