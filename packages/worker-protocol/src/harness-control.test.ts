import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import { hashWorkerRouteToken } from '../../../apps/nanocore/src/runtime/worker-route-token-hash.js';

import {
  HarnessCommandBodySchemas,
  HarnessCommandEnvelopeReaderSchema,
  HarnessCommandEnvelopeSchema,
  HarnessOperationSchema,
  HarnessQueuedCommandBodySchemas,
  HarnessResultEnvelopeReaderSchema,
  HarnessResultEnvelopeSchema,
  isHarnessResultBodyValid,
  parseHarnessResultBody,
  WorkerShimDesiredSetSchema,
  WorkerShimInventoryReaderSchema,
  WorkerShimInventorySchema,
  WorkerShimPollDesiredEnvelopeSchema,
  WorkerShimPollInventoryEnvelopeSchema,
  WorkerStartupFailureReaderSchema,
} from './index.js';

const credential = (letter: string) => letter.repeat(43);
const digest = 'a'.repeat(64);

const sessionOpen = {
  adapterId: 'pi',
  agentSessionCompatibilityKey: digest,
  agentSessionId: 'as_00000000-0000-7b98-8803-ea4242ad797b',
  agentSessionRuntimeBindingId: 'asrb_1',
  capabilityLoopbackCredential: credential('c'),
  effectiveSetupGeneration: 1,
  inferenceLoopbackCredential: credential('i'),
  resume: null,
  threadId: 'th_00000000-0000-7267-800d-a65e1b6a22d7',
  workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
};

const turnStart = {
  aepRef: '/openkit/sessions/as_00000000-0000-7b98-8803-ea4242ad797b/config/package.json',
  agentSessionId: 'as_00000000-0000-7b98-8803-ea4242ad797b',
  agentSessionRuntimeBindingId: 'asrb_1',
  capabilityToken: credential('c'),
  contextPackageId: 'ctxpkg_tu_1',
  contextRef: '/openkit/sessions/as_00000000-0000-7b98-8803-ea4242ad797b/context',
  deadline: '2026-09-30T00:00:00.000Z',
  inferenceToken: credential('i'),
  leaseId: 'lease_1',
  packageSnapshotId: 'aep_1',
  threadId: 'th_00000000-0000-7267-800d-a65e1b6a22d7',
  turnId: 'tu_00000000-0000-7612-9335-5946291cc91e',
  turnSequence: 0,
  workerControlToken: credential('w'),
  workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
};

describe('private Worker Shim poll material codecs', () => {
  const session = {
    sandboxIncarnationId: 'sbxi_00000000-0000-7b98-8803-ea4242ad797b',
    connectionGeneration: 2,
  };
  const worker = {
    workerId: 'wkr_00000000-0000-7b98-8803-ea4242ad797b',
    adapterId: sessionOpen.adapterId,
    agentSessionId: sessionOpen.agentSessionId,
    workSlotRef: 'original-slot',
    resume: null,
  };
  const originalCommand = {
    schemaVersion: 2,
    harnessInstanceId: 'original-harness',
    operationId: digest,
    sequence: 4,
    operation: 'session.open',
    body: sessionOpen,
  };
  const start = { worker, packageSnapshotId: 'original-snapshot', command: originalCommand };
  const empty = {
    desired: {
      session,
      revision: 3,
      workers: [{ state: 'run', worker }],
      inputs: [],
      steers: [],
      interrupts: [],
      acknowledgedOperations: [],
    },
    starts: [start],
    inputs: [],
    steers: [],
    acknowledgedResults: [],
  };

  it('carries the original start snapshot, slot and open without changing the public desired shape', () => {
    expect(WorkerShimPollDesiredEnvelopeSchema.parse(JSON.parse(JSON.stringify(empty)))).toEqual(
      empty
    );
    expect(WorkerShimDesiredSetSchema.parse(empty.desired)).toEqual(empty.desired);
    for (const changed of [
      { ...start, packageSnapshotId: undefined },
      { ...start, worker: { ...worker, workSlotRef: 'other-slot' } },
      { ...start, worker: { ...worker, workerId: session.sandboxIncarnationId } },
      { ...start, command: { ...originalCommand, body: { ...sessionOpen, adapterId: 'other' } } },
      {
        ...start,
        command: {
          ...originalCommand,
          body: { ...sessionOpen, agentSessionId: 'as_00000000-0000-73c3-900f-8d310e4ba201' },
        },
      },
      {
        ...start,
        command: {
          ...originalCommand,
          body: { ...sessionOpen, resume: { locator: sessionOpen.agentSessionId, digest } },
        },
      },
    ]) {
      expect(
        WorkerShimPollDesiredEnvelopeSchema.safeParse({ ...empty, starts: [changed] }).success
      ).toBe(false);
    }
    expect(
      WorkerShimPollDesiredEnvelopeSchema.safeParse({ ...empty, starts: [start, start] }).success
    ).toBe(false);
    expect(
      WorkerShimPollDesiredEnvelopeSchema.safeParse({ ...empty, unexpectedAuthority: true }).success
    ).toBe(false);
  });

  /** Builds B material from the actual Core route-hash producer and the ruled original attempt input reference. */
  function originalInputMaterial() {
    const routeHashes = {
      workerControlTokenHash: hashWorkerRouteToken(turnStart.workerControlToken),
      inferenceTokenHash: hashWorkerRouteToken(turnStart.inferenceToken),
      capabilityTokenHash: hashWorkerRouteToken(turnStart.capabilityToken),
    };
    // Signed B order: worker-control, inference, capability. No token-text hash oracle is copied here.
    const routeGrant = sha256CanonicalJson([
      routeHashes.workerControlTokenHash,
      routeHashes.inferenceTokenHash,
      routeHashes.capabilityTokenHash,
    ]);
    const work = {
      workerId: worker.workerId,
      operationId: 'b'.repeat(64),
      payloadDigest: sha256Hex('original input'),
      attemptId: 'attempt_00000000-0000-7b98-8803-ea4242ad797b',
      turnId: turnStart.turnId,
      inputRef: turnStart.packageSnapshotId,
      routeGrant,
    };
    const command = {
      ...originalCommand,
      operation: 'turn.start',
      operationId: work.operationId,
      body: { ...turnStart, leaseId: work.attemptId },
    };
    const routeBinding = { routeGrant, ...routeHashes };
    const material = { work, command, routeBinding };
    return {
      work,
      command,
      routeBinding,
      material,
      envelope: { ...empty, desired: { ...empty.desired, inputs: [work] }, inputs: [material] },
    };
  }

  it('matches the original input and steer lineage and all three original grant routes', () => {
    const { work, command, routeBinding, material } = originalInputMaterial();
    const steerWork = {
      operationId: 'c'.repeat(64),
      workerId: worker.workerId,
      payloadDigest: sha256Hex('original steer'),
      turnId: work.turnId,
      attemptId: work.attemptId,
      inputRef: 'it_00000000-0000-7b98-8803-ea4242ad797b',
    };
    const steer = {
      work: steerWork,
      command: {
        ...originalCommand,
        operation: 'turn.steer',
        operationId: steerWork.operationId,
        body: {
          agentSessionId: sessionOpen.agentSessionId,
          agentSessionRuntimeBindingId: sessionOpen.agentSessionRuntimeBindingId,
          workspaceId: sessionOpen.workspaceId,
          threadId: sessionOpen.threadId,
          turnId: work.turnId,
          leaseId: work.attemptId,
          packageSnapshotId: turnStart.packageSnapshotId,
          turnSequence: 0,
          inputItemId: steerWork.inputRef,
          inputDigest: steerWork.payloadDigest,
          input: 'original steer',
        },
      },
    };
    const envelope = {
      ...empty,
      desired: { ...empty.desired, inputs: [work], steers: [steerWork] },
      inputs: [material],
      steers: [steer],
    };
    expect(WorkerShimPollDesiredEnvelopeSchema.parse(JSON.parse(JSON.stringify(envelope)))).toEqual(
      envelope
    );
    for (const body of [
      { ...command.body, leaseId: 'attempt_00000000-0000-73c3-900f-8d310e4ba201' },
      { ...command.body, turnId: 'tu_00000000-0000-73c3-900f-8d310e4ba201' },
      { ...command.body, workerControlToken: credential('p') },
      { ...command.body, inferenceToken: credential('p') },
      { ...command.body, capabilityToken: credential('p') },
    ]) {
      expect(
        WorkerShimPollDesiredEnvelopeSchema.safeParse({
          ...envelope,
          inputs: [{ ...material, command: { ...command, body } }],
        }).success
      ).toBe(false);
    }
    for (const changed of [
      { ...work, workerId: 'wkr_00000000-0000-73c3-900f-8d310e4ba201' },
      { ...work, payloadDigest: digest },
      { ...work, routeGrant: 'previous-grant' },
    ]) {
      expect(
        WorkerShimPollDesiredEnvelopeSchema.safeParse({
          ...envelope,
          inputs: [{ ...material, work: changed }],
        }).success
      ).toBe(false);
    }
    // Equal arbitrary labels do not prove the fixed-order original Core grant.
    for (const grant of [
      'arbitrary-matching-label',
      sha256CanonicalJson([
        routeBinding.capabilityTokenHash,
        routeBinding.inferenceTokenHash,
        routeBinding.workerControlTokenHash,
      ]),
    ]) {
      const changedWork = { ...work, routeGrant: grant };
      expect(
        WorkerShimPollDesiredEnvelopeSchema.safeParse({
          ...envelope,
          desired: { ...envelope.desired, inputs: [changedWork] },
          inputs: [
            {
              ...material,
              work: changedWork,
              routeBinding: { ...routeBinding, routeGrant: grant },
            },
          ],
        }).success
      ).toBe(false);
    }
    expect(
      WorkerShimPollDesiredEnvelopeSchema.safeParse({
        ...envelope,
        steers: [
          {
            ...steer,
            command: { ...steer.command, body: { ...steer.command.body, input: 'changed steer' } },
          },
        ],
      }).success
    ).toBe(false);
  });

  it('rejects only a changed input package while preserving the original attempt package positive case', () => {
    const { material, envelope, work } = originalInputMaterial();
    expect(material.command.body.packageSnapshotId).toBe(work.inputRef);
    expect(WorkerShimPollDesiredEnvelopeSchema.parse(envelope)).toEqual(envelope);
    expect(
      WorkerShimPollDesiredEnvelopeSchema.safeParse({
        ...envelope,
        inputs: [
          {
            ...material,
            command: {
              ...material.command,
              body: { ...material.command.body, packageSnapshotId: 'another-valid-package' },
            },
          },
        ],
      }).success
    ).toBe(false);
  });

  it('keeps original results and fingerprint ACKs separate from running inventory and intake ACKs', () => {
    const inventory = {
      session,
      workers: [{ workerId: worker.workerId, state: 'running', stop: { kind: 'best-effort' } }],
      receipts: [],
      interrupts: [],
    };
    const result = {
      schemaVersion: 2,
      harnessInstanceId: 'original-harness',
      operationId: digest,
      sequence: 4,
      disposition: 'succeeded',
      body: {
        state: 'open',
        nativeHandleState: 'pending',
        nativeHandleDigest: null,
        maxActiveTurns: 1,
        workspaceGitBaseline: { commit: '1'.repeat(40), tree: '2'.repeat(40) },
      },
    };
    const evidence = {
      workerId: worker.workerId,
      operation: 'session.open',
      result,
      resultFingerprint: sha256CanonicalJson(result),
    };
    const ready = {
      ...result,
      operationId: 'b'.repeat(64),
      body: {
        ...result.body,
        nativeHandleState: 'ready',
        nativeHandleDigest: digest,
        workspaceGitBaseline: { commit: '3'.repeat(40), tree: '4'.repeat(40) },
      },
    };
    const refusal = {
      ...result,
      operationId: 'c'.repeat(64),
      disposition: 'refused',
      body: {
        reasonCode: 'dependency_failed',
        startupFailure: { stage: 'workspace_materialization', reason: 'missing_file' },
      },
    };
    const envelope = {
      inventory,
      results: [
        evidence,
        {
          ...evidence,
          workerId: 'wkr_00000000-0000-73c3-900f-8d310e4ba201',
          result: ready,
          resultFingerprint: sha256CanonicalJson(ready),
        },
        { ...evidence, result: refusal, resultFingerprint: sha256CanonicalJson(refusal) },
      ],
    };
    expect(
      WorkerShimPollInventoryEnvelopeSchema.parse(JSON.parse(JSON.stringify(envelope)))
    ).toEqual(envelope);
    expect(WorkerShimInventorySchema.parse(inventory)).toEqual(inventory);
    const ack = {
      workerId: evidence.workerId,
      harnessInstanceId: result.harnessInstanceId,
      operationId: result.operationId,
      sequence: result.sequence,
      resultFingerprint: evidence.resultFingerprint,
    };
    const down = { ...empty, acknowledgedResults: [ack] };
    expect(WorkerShimPollDesiredEnvelopeSchema.parse(down)).toEqual(down);
    expect(
      WorkerShimDesiredSetSchema.safeParse({ ...empty.desired, acknowledgedOperations: [ack] })
        .success
    ).toBe(false);
    expect(
      WorkerShimPollInventoryEnvelopeSchema.safeParse({
        ...envelope,
        results: [{ ...evidence, resultFingerprint: 'f'.repeat(64) }],
      }).success
    ).toBe(false);
    expect(
      WorkerShimPollInventoryEnvelopeSchema.safeParse({
        ...envelope,
        results: [
          {
            ...evidence,
            result: { ...result, body: { ...result.body, nativeHandleState: 'running' } },
            resultFingerprint: sha256CanonicalJson({
              ...result,
              body: { ...result.body, nativeHandleState: 'running' },
            }),
          },
        ],
      }).success
    ).toBe(false);
    expect(
      WorkerShimPollDesiredEnvelopeSchema.safeParse({
        ...down,
        acknowledgedResults: [{ ...ack, resultFingerprint: undefined }],
      }).success
    ).toBe(false);
    // A well-shaped but wrong ACK is still data: only the peer with the held original result can compare it.
    expect(
      WorkerShimPollDesiredEnvelopeSchema.safeParse({
        ...down,
        acknowledgedResults: [{ ...ack, resultFingerprint: 'f'.repeat(64) }],
      }).success
    ).toBe(true);
  });
});

describe('staged Worker Shim poll codecs', () => {
  const session = {
    sandboxIncarnationId: 'sbxi_00000000-0000-7b98-8803-ea4242ad797b',
    connectionGeneration: 2,
  };
  const key = {
    operationId: 'input-1',
    workerId: 'wkr_00000000-0000-7b98-8803-ea4242ad797b',
    payloadDigest: digest,
  };
  const target = {
    workerId: key.workerId,
    turnId: turnStart.turnId,
    attemptId: 'attempt_00000000-0000-7b98-8803-ea4242ad797b',
  };
  const otherWorkerId = 'wkr_00000000-0000-73c3-900f-8d310e4ba201';
  const worker = {
    workerId: key.workerId,
    adapterId: 'pi',
    agentSessionId: sessionOpen.agentSessionId,
    workSlotRef: 'slot-1',
    resume: { locator: 'as_00000000-0000-700c-ad9c-2f2b80087807', digest },
  };
  const steer = { ...key, ...target, operationId: 'steer-1', inputRef: 'steer-ref-1' };
  const input = { ...key, ...target, inputRef: 'input-ref-1', routeGrant: 'grant-ref-1' };
  const interrupt = { ...target, requestId: 'request-1', cause: 'observation_limit_reached' };
  const run = { state: 'run', worker };
  const desired = {
    session,
    revision: 3,
    workers: [run, { state: 'stop', workerId: otherWorkerId }],
    inputs: [input],
    steers: [steer],
    interrupts: [interrupt],
    acknowledgedOperations: [key],
  };
  const bestEffort = { workerId: otherWorkerId, state: 'running', stop: { kind: 'best-effort' } };
  const exited = {
    workerId: key.workerId,
    state: 'exited',
    stop: { kind: 'exact', proofKind: 'process-tree' },
    absence: { state: 'absent', workerId: key.workerId, proofKind: 'process-tree' },
  };
  const inputReceipt = { kind: 'input', key, disposition: 'accepted' };
  const interruptReceipt = { ...interrupt, disposition: 'cancelled' };
  const inventory = {
    session,
    workers: [bestEffort, exited],
    receipts: [
      inputReceipt,
      { kind: 'steer', key: { ...key, operationId: steer.operationId }, disposition: 'unknown' },
    ],
    interrupts: [interruptReceipt],
  };

  it('round-trips the complete desired set and inventory through the exact codecs', () => {
    expect(WorkerShimDesiredSetSchema.parse(JSON.parse(JSON.stringify(desired)))).toEqual(desired);
    const encoded = WorkerShimInventorySchema.parse(inventory);
    expect(encoded).toEqual(inventory);
    expect(WorkerShimInventoryReaderSchema.parse(JSON.parse(JSON.stringify(encoded)))).toEqual(
      inventory
    );
  });

  it('rejects a Worker ID in the sandbox selector on both poll directions', () => {
    const wrongSession = { ...session, sandboxIncarnationId: key.workerId };
    expect(
      WorkerShimDesiredSetSchema.safeParse({ ...desired, session: wrongSession }).success
    ).toBe(false);
    expect(
      WorkerShimInventoryReaderSchema.safeParse({ ...inventory, session: wrongSession }).success
    ).toBe(false);
  });

  it.each([
    [
      'run Worker',
      { workers: [{ ...run, worker: { ...worker, workerId: session.sandboxIncarnationId } }] },
    ],
    ['stop Worker', { workers: [{ state: 'stop', workerId: session.sandboxIncarnationId }] }],
    ['input Worker', { inputs: [{ ...input, workerId: session.sandboxIncarnationId }] }],
    ['input attempt', { inputs: [{ ...input, attemptId: target.turnId }] }],
    ['steer Worker', { steers: [{ ...steer, workerId: session.sandboxIncarnationId }] }],
    ['steer attempt', { steers: [{ ...steer, attemptId: target.turnId }] }],
    [
      'interrupt Worker',
      { interrupts: [{ ...interrupt, workerId: session.sandboxIncarnationId }] },
    ],
    ['interrupt attempt', { interrupts: [{ ...interrupt, attemptId: target.turnId }] }],
    [
      'ACK Worker',
      { acknowledgedOperations: [{ ...key, workerId: session.sandboxIncarnationId }] },
    ],
  ])('rejects a wrong-kind %s ID in desired work', (_name, change) => {
    expect(WorkerShimDesiredSetSchema.safeParse({ ...desired, ...change }).success).toBe(false);
  });

  it.each([
    ['an unknown Worker command', { ...desired, workers: [{ ...run, state: 'restart' }] }],
    ['an unknown desired field', { ...desired, shell: 'unexpected' }],
    ['an unknown input field', { ...desired, inputs: [{ ...input, unexpected: true }] }],
    ['a missing route grant', { ...desired, inputs: [{ ...input, routeGrant: undefined }] }],
    ['a missing revision', { ...desired, revision: undefined }],
    [
      'a missing interrupt attempt',
      { ...desired, interrupts: [{ ...interrupt, attemptId: undefined }] },
    ],
    ['an unsupported cutoff', { ...desired, interrupts: [{ ...interrupt, cause: 'other' }] }],
    [
      'an incomplete ACK',
      { ...desired, acknowledgedOperations: [{ ...key, payloadDigest: undefined }] },
    ],
  ])('refuses %s before desired work is usable', (_name, value) => {
    expect(WorkerShimDesiredSetSchema.safeParse(value).success).toBe(false);
  });

  it('strips descriptive inventory additions and refuses those additions on emission', () => {
    const additive = {
      ...inventory,
      note: 'descriptive',
      workers: [
        bestEffort,
        {
          ...exited,
          note: 'descriptive',
          stop: { ...exited.stop, note: 'descriptive' },
          absence: { ...exited.absence, note: 'descriptive' },
        },
      ],
      receipts: [{ ...inputReceipt, key: { ...key, note: 'descriptive' } }, inventory.receipts[1]],
      interrupts: [{ ...interruptReceipt, note: 'descriptive' }],
    };
    expect(WorkerShimInventoryReaderSchema.parse(additive)).toEqual(inventory);
    expect(WorkerShimInventorySchema.safeParse(additive).success).toBe(false);
    expect(
      WorkerShimInventorySchema.safeParse({ ...inventory, workers: additive.workers }).success
    ).toBe(false);
  });

  it.each([
    ['observed Worker', { workers: [{ ...bestEffort, workerId: session.sandboxIncarnationId }] }],
    [
      'absent Worker',
      {
        workers: [
          { ...exited, absence: { ...exited.absence, workerId: session.sandboxIncarnationId } },
        ],
      },
    ],
    [
      'receipt Worker',
      { receipts: [{ ...inputReceipt, key: { ...key, workerId: session.sandboxIncarnationId } }] },
    ],
    [
      'interrupt receipt Worker',
      { interrupts: [{ ...interruptReceipt, workerId: session.sandboxIncarnationId }] },
    ],
    [
      'interrupt receipt attempt',
      { interrupts: [{ ...interruptReceipt, attemptId: target.turnId }] },
    ],
  ])('rejects a wrong-kind %s ID in inventory', (_name, change) => {
    expect(WorkerShimInventoryReaderSchema.safeParse({ ...inventory, ...change }).success).toBe(
      false
    );
  });

  const requirement = { requiredFeatures: ['unsupported-feature'] };

  it.each([
    ['inventory', requirement],
    ['Worker observation', { workers: [{ ...exited, ...requirement }] }],
    [
      'best-effort stop',
      { workers: [{ ...bestEffort, stop: { ...bestEffort.stop, ...requirement } }] },
    ],
    ['exact stop', { workers: [{ ...exited, stop: { ...exited.stop, ...requirement } }] }],
    ['absence proof', { workers: [{ ...exited, absence: { ...exited.absence, ...requirement } }] }],
    ['original receipt', { receipts: [{ ...inputReceipt, ...requirement }] }],
    ['receipt key', { receipts: [{ ...inputReceipt, key: { ...key, ...requirement } }] }],
    ['interrupt receipt', { interrupts: [{ ...interruptReceipt, ...requirement }] }],
  ])('rejects an unsupported required feature on the %s', (_name, change) => {
    expect(WorkerShimInventoryReaderSchema.safeParse({ ...inventory, ...change }).success).toBe(
      false
    );
  });

  it.each(['actor', 'responsibleUserId'])('rejects the Worker-supplied %s', (field) => {
    const claimedUser = 'usr_00000000-0000-73c3-900f-8d310e4ba201';
    expect(
      WorkerShimInventoryReaderSchema.safeParse({ ...inventory, [field]: claimedUser }).success
    ).toBe(false);
  });

  it.each([
    [
      'unknown receipt disposition',
      { ...inventory, receipts: [{ ...inputReceipt, disposition: 'queued' }] },
    ],
    ['missing inventory receipts', { ...inventory, receipts: undefined }],
    ['unknown proof scope', { ...inventory, workers: [{ ...exited, stop: { kind: 'other' } }] }],
    [
      'missing proof kind',
      {
        ...inventory,
        workers: [{ ...exited, absence: { ...exited.absence, proofKind: undefined } }],
      },
    ],
  ])('rejects %s in a report', (_name, value) => {
    expect(WorkerShimInventoryReaderSchema.safeParse(value).success).toBe(false);
  });

  it('keeps the existing retained command bodies and descriptive result readable', () => {
    const {
      capabilityLoopbackCredential: _c,
      inferenceLoopbackCredential: _i,
      ...open
    } = sessionOpen;
    const { capabilityToken: _p, inferenceToken: _q, workerControlToken: _w, ...start } = turnStart;
    expect(
      HarnessQueuedCommandBodySchemas['session.open'].parse(JSON.parse(JSON.stringify(open)))
    ).toEqual(open);
    expect(
      HarnessQueuedCommandBodySchemas['turn.start'].parse(JSON.parse(JSON.stringify(start)))
    ).toEqual(start);
    const baseline = { commit: 'b'.repeat(40), tree: 'c'.repeat(40) };
    const body = {
      state: 'open',
      nativeHandleState: 'ready',
      nativeHandleDigest: digest,
      maxActiveTurns: 20,
      workspaceGitBaseline: { ...baseline, note: 'ignored by retained reader' },
    };
    const result = HarnessResultEnvelopeReaderSchema.parse(
      JSON.parse(
        JSON.stringify({
          body,
          disposition: 'succeeded',
          harnessInstanceId: 'harness-1',
          operationId: digest,
          schemaVersion: 2,
          sequence: 0,
        })
      )
    );
    expect(parseHarnessResultBody('session.open', result)).toEqual({
      ...body,
      workspaceGitBaseline: baseline,
    });
  });
});

describe('private Harness command bodies', () => {
  it('carries positive authored capacity and a closed exhausted-bound diagnostic', () => {
    const schema = HarnessCommandBodySchemas['session.open'];
    expect(schema.safeParse({ ...sessionOpen, maxActiveTurns: 20 }).success).toBe(true);
    expect(schema.safeParse({ ...sessionOpen, maxActiveTurns: 8 }).success).toBe(true);
    for (const maxActiveTurns of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      expect(schema.safeParse({ ...sessionOpen, maxActiveTurns }).success).toBe(false);
    expect(
      isHarnessResultBodyValid('turn.start', {
        disposition: 'refused',
        body: { reasonCode: 'busy', exhaustedBound: 'harness.activeTurns' },
      })
    ).toBe(true);
    expect(
      isHarnessResultBodyValid('turn.start', {
        disposition: 'refused',
        body: { reasonCode: 'busy', exhaustedBound: 'guessed_memory' },
      })
    ).toBe(false);
  });

  it('has exactly the seven fixed operations', () => {
    expect(HarnessOperationSchema.options).toEqual([
      'session.open',
      'session.inspect',
      'turn.start',
      'turn.steer',
      'turn.interrupt',
      'session.close',
      'harness.drain',
    ]);
  });

  it('requires both distinct session loopback credentials on every session.open', () => {
    const schema = HarnessCommandBodySchemas['session.open'];
    expect(schema.safeParse(sessionOpen).success).toBe(true);
    const { capabilityLoopbackCredential: _c, ...withoutCapability } = sessionOpen;
    const { inferenceLoopbackCredential: _i, ...withoutInference } = sessionOpen;
    expect(schema.safeParse(withoutCapability).success).toBe(false);
    expect(schema.safeParse(withoutInference).success).toBe(false);
    expect(
      schema.safeParse({ ...sessionOpen, capabilityLoopbackCredential: credential('i') }).success
    ).toBe(false);
    expect(schema.safeParse({ ...sessionOpen, inferenceLoopbackCredential: 'short' }).success).toBe(
      false
    );
  });

  it('carries resume as null or the exact predecessor locator and digest pair', () => {
    const schema = HarnessCommandBodySchemas['session.open'];
    expect(
      schema.safeParse({
        ...sessionOpen,
        resume: { digest, locator: 'as_00000000-0000-700c-ad9c-2f2b80087807' },
      }).success
    ).toBe(true);
    const { resume: _resume, ...withoutResume } = sessionOpen;
    expect(schema.safeParse(withoutResume).success).toBe(false);
    for (const resume of [
      { locator: 'as_00000000-0000-700c-ad9c-2f2b80087807' },
      { digest, locator: 'as_00000000-0000-700c-ad9c-2f2b80087807', path: '/sandbox' },
      { digest: 'A'.repeat(64), locator: 'as_00000000-0000-700c-ad9c-2f2b80087807' },
      { digest, locator: '' },
    ]) {
      expect(schema.safeParse({ ...sessionOpen, resume }).success).toBe(false);
    }
  });

  it('accepts the session-static runtime environment only on session.open', () => {
    const runtimeEnvironment = { GITHUB_TOKEN: 'value' };
    expect(
      HarnessCommandBodySchemas['session.open'].safeParse({ ...sessionOpen, runtimeEnvironment })
        .success
    ).toBe(true);
    expect(
      HarnessCommandBodySchemas['turn.start'].safeParse({ ...turnStart, runtimeEnvironment })
        .success
    ).toBe(false);
    expect(
      HarnessCommandBodySchemas['session.open'].safeParse({
        ...sessionOpen,
        runtimeEnvironment: { 'BAD-NAME': 'value' },
      }).success
    ).toBe(false);
    const maxEntries = Object.fromEntries(
      Array.from({ length: 128 }, (_, index) => [`VAR_${index}`, 'v'])
    );
    expect(
      HarnessCommandBodySchemas['session.open'].safeParse({
        ...sessionOpen,
        runtimeEnvironment: { ...maxEntries, VAR_0: 'x'.repeat(64 * 1024) },
      }).success
    ).toBe(true);
    for (const invalidEnv of [
      { EMPTY: '' },
      { NUL_BYTE: 'a\0b' },
      { TOO_LONG: 'x'.repeat(64 * 1024 + 1) },
      { ...maxEntries, VAR_128: 'v' },
    ]) {
      expect(
        HarnessCommandBodySchemas['session.open'].safeParse({
          ...sessionOpen,
          runtimeEnvironment: invalidEnv,
        }).success
      ).toBe(false);
    }
  });

  it('rejects unparseable turn.start deadlines and negative turnSequence', () => {
    for (const schema of [
      HarnessCommandBodySchemas['turn.start'],
      HarnessQueuedCommandBodySchemas['turn.start'],
    ]) {
      const candidate =
        schema === HarnessQueuedCommandBodySchemas['turn.start']
          ? (() => {
              const {
                capabilityToken: _c,
                inferenceToken: _i,
                workerControlToken: _w,
                ...queued
              } = turnStart;
              return queued;
            })()
          : turnStart;
      expect(schema.safeParse({ ...candidate, deadline: 'not-a-timestamp' }).success).toBe(false);
      expect(schema.safeParse({ ...candidate, turnSequence: -1 }).success).toBe(false);
    }
  });

  it('rejects retired and extra session.open fields', () => {
    for (const extra of [{ storageRef: 'st_1' }, { workSlotRef: 'slot' }, { argv: ['sh'] }]) {
      expect(
        HarnessCommandBodySchemas['session.open'].safeParse({ ...sessionOpen, ...extra }).success
      ).toBe(false);
    }
  });

  it('keeps raw credentials out of the queued bodies', () => {
    const {
      capabilityLoopbackCredential: _c,
      inferenceLoopbackCredential: _i,
      ...queuedOpen
    } = sessionOpen;
    expect(HarnessQueuedCommandBodySchemas['session.open'].safeParse(queuedOpen).success).toBe(
      true
    );
    expect(HarnessQueuedCommandBodySchemas['session.open'].safeParse(sessionOpen).success).toBe(
      false
    );
    const {
      capabilityToken: _ct,
      inferenceToken: _it,
      workerControlToken: _wt,
      ...queuedStart
    } = turnStart;
    expect(HarnessQueuedCommandBodySchemas['turn.start'].safeParse(queuedStart).success).toBe(true);
    expect(HarnessQueuedCommandBodySchemas['turn.start'].safeParse(turnStart).success).toBe(false);
  });

  it('requires three distinct turn.start route tokens', () => {
    const schema = HarnessCommandBodySchemas['turn.start'];
    expect(schema.safeParse(turnStart).success).toBe(true);
    expect(schema.safeParse({ ...turnStart, inferenceToken: credential('w') }).success).toBe(false);
  });

  it('accepts only the interrupt purpose', () => {
    const body = {
      agentSessionId: 'as_00000000-0000-7b98-8803-ea4242ad797b',
      agentSessionRuntimeBindingId: 'asrb_1',
      leaseId: 'lease_1',
      purpose: 'interrupt',
      turnId: 'tu_00000000-0000-7612-9335-5946291cc91e',
    };
    const schema = HarnessCommandBodySchemas['turn.interrupt'];
    expect(schema.safeParse(body).success).toBe(true);
    expect(schema.safeParse({ ...body, purpose: 'human-gate' }).success).toBe(false);
    const { purpose: _purpose, ...withoutPurpose } = body;
    expect(schema.safeParse(withoutPurpose).success).toBe(false);
  });

  it('has a closed command envelope without an adapter selector', () => {
    const command = {
      body: {},
      harnessInstanceId: 'hi_1',
      operation: 'harness.drain',
      operationId: digest,
      schemaVersion: 2,
      sequence: 0,
    };
    expect(HarnessCommandEnvelopeSchema.safeParse(command).success).toBe(true);
    expect(HarnessCommandEnvelopeReaderSchema.parse({ ...command, note: 'ignored' })).toEqual(
      command
    );
    expect(
      HarnessCommandEnvelopeSchema.safeParse({ ...command, note: 'emitter typo' }).success
    ).toBe(false);
    expect(
      HarnessCommandEnvelopeReaderSchema.safeParse({ ...command, operation: 'shell.exec' }).success
    ).toBe(false);
    expect(HarnessCommandEnvelopeSchema.safeParse({ ...command, adapterId: 'pi' }).success).toBe(
      false
    );
    expect(
      HarnessCommandEnvelopeSchema.safeParse({ ...command, operation: 'shell.exec' }).success
    ).toBe(false);
  });
});

describe('private Harness results', () => {
  const envelope = {
    body: { reasonCode: 'outcome_unknown' },
    disposition: 'unknown',
    harnessInstanceId: 'hi_1',
    operationId: digest,
    schemaVersion: 2,
    sequence: 3,
  };

  it('has a closed result envelope', () => {
    expect(HarnessResultEnvelopeSchema.safeParse(envelope).success).toBe(true);
    expect(HarnessResultEnvelopeReaderSchema.parse({ ...envelope, note: 'ignored' })).toEqual(
      envelope
    );
    expect(
      HarnessResultEnvelopeReaderSchema.safeParse({ ...envelope, disposition: 'future' }).success
    ).toBe(false);
    expect(HarnessResultEnvelopeSchema.safeParse({ ...envelope, extra: true }).success).toBe(false);
  });

  it('admits retained session work only on exact reopen refusal', () => {
    const body = { reasonCode: 'dependency_failed', retainedSessionWork: 'suspended' };
    const refusal = { disposition: 'refused' as const, body };
    expect(isHarnessResultBodyValid('session.open', refusal)).toBe(true);
    expect(parseHarnessResultBody('session.open', refusal)).toEqual(body);
    expect(isHarnessResultBodyValid('turn.start', refusal)).toBe(false);
    expect(() => parseHarnessResultBody('turn.start', refusal)).toThrow();
    expect(
      isHarnessResultBodyValid('session.open', {
        ...refusal,
        body: { ...body, reasonCode: 'conflict' },
      })
    ).toBe(false);
  });

  it('admits measured Sandbox HEAD and tree only on session.open', () => {
    const body = {
      maxActiveTurns: 1,
      nativeHandleDigest: null,
      nativeHandleState: 'pending',
      state: 'open',
      workspaceGitBaseline: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) },
    };
    expect(isHarnessResultBodyValid('session.open', { disposition: 'succeeded', body })).toBe(true);
    const sha256Baseline = { commit: 'a'.repeat(64), tree: 'b'.repeat(64) };
    expect(
      isHarnessResultBodyValid('session.open', {
        disposition: 'succeeded',
        body: { ...body, workspaceGitBaseline: sha256Baseline },
      })
    ).toBe(true);
    expect(
      parseHarnessResultBody('session.open', {
        disposition: 'succeeded',
        body: {
          ...body,
          workspaceGitBaseline: { ...sha256Baseline, note: 'ignored' },
        },
      })
    ).toEqual({ ...body, workspaceGitBaseline: sha256Baseline });
    for (const report of [
      { commit: 'invalid', tree: 'b'.repeat(40) },
      { commit: 'a'.repeat(50), tree: 'b'.repeat(40) },
      { commit: 'A'.repeat(40), tree: 'b'.repeat(40) },
      { commit: 'a'.repeat(40) },
      { commit: 'a'.repeat(40), tree: 'b'.repeat(40), hostPath: '/host' },
    ])
      expect(
        isHarnessResultBodyValid('session.open', {
          disposition: 'succeeded',
          body: { ...body, workspaceGitBaseline: report },
        })
      ).toBe(false);
    expect(
      isHarnessResultBodyValid('turn.start', {
        disposition: 'succeeded',
        body: {
          state: 'started',
          nativeHandleState: 'pending',
          nativeHandleDigest: null,
          workspaceGitBaseline: body.workspaceGitBaseline,
        },
      })
    ).toBe(false);
  });

  it('validates each success body exactly', () => {
    const valid: Array<[Parameters<typeof isHarnessResultBodyValid>[0], Record<string, unknown>]> =
      [
        [
          'session.open',
          {
            maxActiveTurns: 1,
            nativeHandleDigest: null,
            nativeHandleState: 'pending',
            state: 'open',
          },
        ],
        [
          'turn.start',
          { nativeHandleDigest: digest, nativeHandleState: 'ready', state: 'started' },
        ],
        ['turn.interrupt', { state: 'interrupted' }],
        ['turn.interrupt', { childState: 'running', state: 'interrupted' }],
        ['session.close', { privateState: 'absent', state: 'closed' }],
        [
          'session.inspect',
          {
            childState: 'running',
            cleanupState: 'clean',
            nativeHandleDigest: digest,
            nativeHandleState: 'ready',
            state: 'open',
          },
        ],
        ['harness.drain', { activeTurns: 0, openSessions: 2, state: 'draining' }],
      ];
    for (const [operation, body] of valid) {
      expect(isHarnessResultBodyValid(operation, { body, disposition: 'succeeded' })).toBe(true);
      expect(
        parseHarnessResultBody(operation, {
          body: { ...body, note: 'ignored' },
          disposition: 'succeeded',
        })
      ).toEqual(body);
      expect(
        isHarnessResultBodyValid(operation, {
          body: { ...body, note: 'emitter typo' },
          disposition: 'succeeded',
        })
      ).toBe(false);
      expect(() =>
        parseHarnessResultBody(operation, {
          body: { ...body, state: 'future' },
          disposition: 'succeeded',
        })
      ).toThrow();
      const { state: _state, ...missing } = body;
      expect(() =>
        parseHarnessResultBody(operation, { body: missing, disposition: 'succeeded' })
      ).toThrow();
    }
    const invalid: Array<
      [Parameters<typeof isHarnessResultBodyValid>[0], Record<string, unknown>]
    > = [
      [
        'session.open',
        {
          maxActiveTurns: 1,
          nativeHandleDigest: digest,
          nativeHandleState: 'pending',
          state: 'open',
        },
      ],
      ['turn.start', { nativeHandleDigest: null, nativeHandleState: 'ready', state: 'started' }],
      ['turn.interrupt', { state: 'interrupted', status: 'blocked' }],
      ['session.close', { state: 'closed' }],
    ];
    for (const [operation, body] of invalid) {
      expect(isHarnessResultBodyValid(operation, { body, disposition: 'succeeded' })).toBe(false);
    }
  });

  it('accepts startup failure only on a dependency-failed turn.start refusal', () => {
    const startupFailure = { reason: 'failed', stage: 'package_validation' };
    expect(
      isHarnessResultBodyValid('turn.start', {
        body: { reasonCode: 'dependency_failed', startupFailure },
        disposition: 'refused',
      })
    ).toBe(true);
    expect(
      isHarnessResultBodyValid('session.open', {
        body: { reasonCode: 'dependency_failed', startupFailure },
        disposition: 'refused',
      })
    ).toBe(false);
    const materializationFailure = {
      reason: 'git_fetch_failed' as const,
      stage: 'workspace_materialization' as const,
    };
    expect(
      isHarnessResultBodyValid('session.open', {
        body: { reasonCode: 'dependency_failed', startupFailure: materializationFailure },
        disposition: 'refused',
      })
    ).toBe(true);
    expect(
      parseHarnessResultBody('session.open', {
        body: {
          reasonCode: 'dependency_failed',
          startupFailure: { ...materializationFailure, note: 'ignored' },
        },
        disposition: 'refused',
      })
    ).toEqual({ reasonCode: 'dependency_failed', startupFailure: materializationFailure });
    expect(
      isHarnessResultBodyValid('session.open', {
        body: { reasonCode: 'busy', startupFailure: materializationFailure },
        disposition: 'refused',
      })
    ).toBe(false);
    expect(() =>
      parseHarnessResultBody('session.open', {
        body: { reasonCode: 'busy', startupFailure: materializationFailure },
        disposition: 'refused',
      })
    ).toThrow('Harness startup failure is invalid for this operation.');
    expect(
      isHarnessResultBodyValid('turn.start', {
        body: { reasonCode: 'ask_user' },
        disposition: 'refused',
      })
    ).toBe(false);
    expect(
      isHarnessResultBodyValid('turn.start', {
        body: { reasonCode: 'outcome_unknown' },
        disposition: 'unknown',
      })
    ).toBe(true);
  });
});

/** Inert extensions cannot add native execution or required command semantics. */
describe('exact Harness effect instructions', () => {
  it('refuses additions and unowned authority before forwarding', () => {
    const schema = HarnessQueuedCommandBodySchemas['session.inspect'];
    const core = {
      agentSessionId: 'as_00000000-0000-7b98-8803-ea4242ad797b',
      agentSessionRuntimeBindingId: 'asrb_1',
    };
    expect(schema.safeParse({ ...core, note: 'ignored' }).success).toBe(false);
    for (const field of [
      'command',
      'env',
      'nativeEnvironment',
      'runtimeEnvironment',
      'requiredFeatures',
      'minCoreVersion',
      'token',
      'resume',
    ])
      expect(schema.safeParse({ ...core, [field]: {} }).success).toBe(false);
  });
});

/** Refusal and uncertainty are descriptive, while diagnostic applicability remains closed. */
describe('Harness descriptive diagnostics', () => {
  it('strips refused and unknown bodies and refuses unknown core reasons or unrelated startup failures', () => {
    expect(
      parseHarnessResultBody('session.inspect', {
        disposition: 'refused',
        body: { reasonCode: 'missing', note: 'ignored' },
      })
    ).toEqual({ reasonCode: 'missing' });
    expect(
      parseHarnessResultBody('session.inspect', {
        disposition: 'unknown',
        body: { reasonCode: 'outcome_unknown', note: 'ignored' },
      })
    ).toEqual({ reasonCode: 'outcome_unknown' });
    for (const disposition of ['refused', 'unknown'] as const) {
      expect(() =>
        parseHarnessResultBody('session.inspect', { disposition, body: { reasonCode: 'future' } })
      ).toThrow();
      expect(() => parseHarnessResultBody('session.inspect', { disposition, body: {} })).toThrow();
    }
    expect(() =>
      parseHarnessResultBody('session.inspect', {
        disposition: 'unknown',
        body: {
          reasonCode: 'outcome_unknown',
          startupFailure: { stage: 'workspace_materialization', reason: 'failed' },
        },
      })
    ).toThrow();
    expect(() =>
      parseHarnessResultBody('turn.interrupt', {
        disposition: 'succeeded',
        body: {
          state: 'interrupted',
          startupFailure: { stage: 'workspace_materialization', reason: 'failed' },
        },
      })
    ).toThrow();
    expect(() =>
      parseHarnessResultBody('session.inspect', {
        disposition: 'refused',
        body: {
          reasonCode: 'dependency_failed',
          startupFailure: { stage: 'workspace_materialization', reason: 'failed' },
        },
      })
    ).toThrow();
  });
  it('reads nested Git explanation additions while keeping cross-field constraints', () => {
    const core = {
      stage: 'workspace_materialization',
      reason: 'git_fetch_http_refused',
      explanation: {
        code: 'git_fetch_http_refused',
        stage: 'workspace_materialization',
        operation: 'git.fetch',
        dependency: 'git_remote',
        producer: 'worker-shim',
        observedAt: '2026-09-22T00:00:00.000Z',
        basis: 'direct_observation',
        subprocess: 'exit',
        httpStatus: 403,
        enforcement: 'unavailable',
        evidence: { availability: 'partial', outputTruncated: false },
      },
    };
    expect(
      WorkerStartupFailureReaderSchema.parse({
        ...core,
        note: 'ignored',
        explanation: {
          ...core.explanation,
          note: 'ignored',
          evidence: { ...core.explanation.evidence, note: 'ignored' },
        },
      })
    ).toEqual(core);
    expect(
      WorkerStartupFailureReaderSchema.safeParse({ ...core, reason: 'git_fetch_tls_failed' })
        .success
    ).toBe(false);
    expect(
      WorkerStartupFailureReaderSchema.safeParse({
        ...core,
        explanation: { ...core.explanation, httpStatus: null },
      }).success
    ).toBe(false);
  });
});

describe('Codex preparation warning carriage', () => {
  const warning = {
    code: 'native_config_collision',
    message:
      'Warning: an authored MCP entry conflicts with a protected OpenKit id. Rename the authored entry before retrying this Turn.',
  };
  const receipt = {
    disposition: 'refused' as const,
    body: { reasonCode: 'dependency_failed', diagnostics: [warning] },
  };

  it('preserves one safe warning and the original reason, including old receipts', () => {
    expect(isHarnessResultBodyValid('turn.start', receipt)).toBe(true);
    expect(parseHarnessResultBody('turn.start', receipt)).toEqual(receipt.body);
    expect(
      parseHarnessResultBody('turn.start', {
        ...receipt,
        body: { ...receipt.body, diagnostics: [{ ...warning, path: '/ignored-addition' }] },
      })
    ).toEqual(receipt.body);
    const oldReceipt = { ...receipt, body: { reasonCode: 'dependency_failed' } };
    expect(isHarnessResultBodyValid('turn.start', oldReceipt)).toBe(true);
    expect(parseHarnessResultBody('turn.start', oldReceipt)).toEqual(oldReceipt.body);
  });

  it('rejects foreign operations, dispositions, reasons, and unsafe warning payloads', () => {
    for (const operation of HarnessOperationSchema.options.filter(
      (name) => name !== 'turn.start'
    )) {
      expect(isHarnessResultBodyValid(operation, receipt)).toBe(false);
      expect(() => parseHarnessResultBody(operation, receipt)).toThrow();
    }
    for (const disposition of ['succeeded', 'unknown'] as const) {
      const invalid = { ...receipt, disposition };
      expect(isHarnessResultBodyValid('turn.start', invalid)).toBe(false);
      expect(() => parseHarnessResultBody('turn.start', invalid)).toThrow();
    }
    for (const body of [
      { ...receipt.body, reasonCode: 'busy' },
      { ...receipt.body, diagnostics: [] },
      { ...receipt.body, diagnostics: [warning, warning] },
      { ...receipt.body, diagnostics: [{ ...warning, code: 'unknown' }] },
      { ...receipt.body, diagnostics: [{ ...warning, message: '/private/path secret' }] },
      { ...receipt.body, diagnostics: [{ ...warning, message: 'x'.repeat(257) }] },
    ]) {
      const invalid = { ...receipt, body };
      expect(isHarnessResultBodyValid('turn.start', invalid)).toBe(false);
      expect(() => parseHarnessResultBody('turn.start', invalid)).toThrow();
    }
  });
});

describe('private live-steer carriage', () => {
  it('queues references only and materializes bounded exact user text on the live exchange', () => {
    expect(HarnessOperationSchema.safeParse('turn.steer').success).toBe(true);
    const queued = {
      agentSessionId: turnStart.agentSessionId,
      agentSessionRuntimeBindingId: turnStart.agentSessionRuntimeBindingId,
      workspaceId: turnStart.workspaceId,
      threadId: turnStart.threadId,
      turnId: turnStart.turnId,
      leaseId: turnStart.leaseId,
      packageSnapshotId: turnStart.packageSnapshotId,
      turnSequence: turnStart.turnSequence,
      inputItemId: 'it_00000000-0000-7000-8000-000000000801',
      inputDigest: digest,
    };
    const queuedSchema = (
      HarnessQueuedCommandBodySchemas as Record<string, import('zod').z.ZodType>
    )['turn.steer']!;
    const wireSchema = (HarnessCommandBodySchemas as Record<string, import('zod').z.ZodType>)[
      'turn.steer'
    ]!;
    expect(queuedSchema.parse(queued)).toEqual(queued);
    expect(queuedSchema.safeParse({ ...queued, input: 'private text' }).success).toBe(false);
    expect(wireSchema.safeParse(queued).success).toBe(false);
    expect(wireSchema.parse({ ...queued, input: '  exact text\n' })).toEqual({
      ...queued,
      input: '  exact text\n',
    });
    expect(wireSchema.safeParse({ ...queued, input: 'é'.repeat(8193) }).success).toBe(false);
    expect(wireSchema.safeParse({ ...queued, input: '  ' }).success).toBe(false);
    expect(wireSchema.safeParse({ ...queued, input: 'text', modelId: 'authority' }).success).toBe(
      false
    );
  });
});
