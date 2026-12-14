import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { API } from 'typescript/unstable/sync';
import { expect, expectTypeOf, it } from 'vitest';
import type { WorkerBackendSessionRecord } from '../runtime/worker-backend-session-records.js';
import { frameControlScalarText, readControlScalarText } from './control-store-input.js';
import {
  CONTROL_WORKER_VERSION,
  type ControlWorkerReply,
} from './control-store-worker-protocol.js';
import { ControlCoreJournalInputSchema } from './core-journal-codecs.js';
import {
  CoreWriteEntryError,
  freezeCoreWriteCommand,
  projectFrozenCommandPayloadCopy,
} from './core-write-command.js';
import {
  type CommandFinalAck,
  createCommandDecisionCell,
  readDecisionWord,
  sealDecisionFinal,
  tryMainRevoke,
  tryWorkerDecide,
} from './core-write-decision-word.js';
import type { WorkerBarrierEntry, WorkerBarrierReply } from './core-write-lifecycle.js';
import { projectOutcomeForRoute } from './core-write-outcomes.js';
import {
  type AdmittedNanoHostOwnerV2,
  type BindAdmittedNanoHostOwnerV2Input,
  buildCoreWriteFailureResult,
  type CoreWriteOperationOkReply,
  type CoreWriteSubmitResult,
  isCoreWriteWireCommandEnvelope,
} from './core-write-ports.js';
import type { CoreWriteReadQueryMap } from './core-write-reads.js';
import { deadlineFromTimeoutMs, nowMonotonicMs } from './core-write-time.js';
import type { readNanoHostDesiredSet } from './nanohost-desired-objects-native.js';
import type { RuntimePolicyPublicationResult } from './runtime-policy-publication.js';
import type { StorageResult } from './storage-owner.js';

// NanoCore excludes *.test.ts from its regular tsc project. Use the installed
// TypeScript 7 compiler once per suite, with a virtual config that explicitly
// includes this file. Report each expectTypeOf diagnostic on its own Vitest item.
let diagnostics: Map<string, string[]> | undefined;
function typeErrors(item: string): string[] {
  if (diagnostics) return diagnostics.get(item) ?? [];
  const file = fileURLToPath(import.meta.url);
  const source = readFileSync(file, 'utf8');
  const root = resolve(dirname(file), '../..');
  const config = join(root, 'tsconfig.c0-r3-acceptance.json');
  const project = JSON.stringify({ extends: './tsconfig.json', files: [file], include: [] });
  const api = new API({
    cwd: root,
    fs: {
      fileExists: (path) => (path === config ? true : undefined),
      readFile: (path) => (path === config ? project : undefined),
    },
  });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    const program = snapshot.getProject(config)?.program;
    if (!program?.getSourceFile(file)) throw new Error('Acceptance file missing from type check');
    const byItem = new Map<string, string[]>();
    for (const error of program.getSemanticDiagnostics(file)) {
      const before = source.slice(0, error.pos);
      const owner = [...before.matchAll(/^it\(\s*['"](A\d+|C2a)\b/gm)].at(-1)?.[1];
      const message = `TS${error.code} at line ${before.split('\n').length}: ${error.text}`;
      if (!owner) throw new Error(message);
      byItem.set(owner, [...(byItem.get(owner) ?? []), message]);
    }
    diagnostics = byItem;
    return byItem.get(item) ?? [];
  } finally {
    api.close();
  }
}

function expectTypes(item: string) {
  const errors = typeErrors(item);
  expect(errors, errors.join('\n')).toEqual([]);
}

const owner = { kind: 'server', ownerId: 'c', databaseKey: 'core', openingGeneration: 1 } as const;
const originalKey = Object.freeze({ kind: 'receipt', scope: 'core', key: 'k' } as const);
const tenure = {
  deploymentId: 'deployment-1',
  identityId: 'identity-1',
  targetId: 'target-1',
  physicalEpoch: 'hepoch_01950000-0000-7000-8000-000000000099',
  receiptStoreId: 'a'.repeat(64),
  connectionId: 'connection-1',
  connectionGeneration: 1,
} as const;

function entry() {
  return {
    family: 'core-journal',
    operation: 'core-journal',
    commandId: 17,
    owner,
    originalKey,
    deadline: deadlineFromTimeoutMs(10_000),
  } as const;
}

function emptySync() {
  const { physicalEpoch, receiptStoreId, connectionGeneration } = tenure;
  return {
    database: owner.databaseKey,
    operation: 'core-journal',
    input: ControlCoreJournalInputSchema.parse({
      kind: 'host-desired-objects',
      mutation: {
        kind: 'apply-sync',
        targetId: tenure.targetId,
        observedAt: '2026-12-14T00:00:00Z',
        inventory: {
          schemaVersion: 1,
          session: { physicalEpoch, receiptStoreId, connectionGeneration },
          seq: 1,
          appliedRevision: 0,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [],
        },
      },
    }),
  } as const;
}

it('A1 exposes the callable owner binding and typed desired-set and backend-session reads', () => {
  type Bind = (
    input: BindAdmittedNanoHostOwnerV2Input
  ) => Promise<StorageResult<'nanohost', AdmittedNanoHostOwnerV2>>;
  expectTypeOf<import('./core-write-ports.js').BindAdmittedNanoHostOwnerV2>().toExtend<Bind>();
  type Desired = CoreWriteReadQueryMap['nanohost.desired-set'];
  type Session = CoreWriteReadQueryMap['nanohost.backend-session'];
  expectTypeOf<{ targetId: string }>().toExtend<Desired['params']>();
  expectTypeOf<Desired['result']>().toEqualTypeOf<ReturnType<typeof readNanoHostDesiredSet>>();
  expectTypeOf<{ attemptId: string }>().toExtend<Session['params']>();
  expectTypeOf<WorkerBackendSessionRecord>().toExtend<Session['result']>();
  expectTypeOf<Session['result']>().toExtend<WorkerBackendSessionRecord | null>();
  expectTypes('A1');
}, 60_000);

it('A2 rejects missing order and mismatched operations while admitting a correlated wire request', () => {
  const command = emptySync();
  const frozen = freezeCoreWriteCommand({ ...entry(), expectedTenure: tenure, payload: command });
  const wire = structuredClone({
    kind: 'core-write-command',
    protocolVersion: CONTROL_WORKER_VERSION,
    hostIncarnation: 'host-0#1',
    id: frozen.commandId,
    operation: command.operation,
    portKind: 'ordinary',
    originalKey,
    inputDigest: frozen.inputDigest,
    expectedTenure: tenure,
    deadline: frozen.deadline,
    decisionCell: frozen.decisionCell,
    stagePlan: frozen.stagePlan,
    command,
    crossPortOrder: { causalLaneKey: 'core', barrierEpoch: 1, predecessorCommandId: null },
  });
  expect(isCoreWriteWireCommandEnvelope(wire)).toBe(true);
  const { crossPortOrder, ...unordered } = wire;
  expect.soft(isCoreWriteWireCommandEnvelope(unordered)).toBe(false);
  expect.soft(isCoreWriteWireCommandEnvelope({ ...wire, operation: 'vault' })).toBe(false);
  expect
    .soft(
      isCoreWriteWireCommandEnvelope({
        ...wire,
        crossPortOrder: { barrierEpoch: crossPortOrder.barrierEpoch },
      })
    )
    .toBe(false);
  // An ordinary barrier must be orderable relative to private result messages.
  type Cut = Extract<WorkerBarrierEntry, { barrierKind: 'capture-cut' }>;
  expectTypeOf<Cut>().toExtend<
    { crossPortOrder: { barrierEpoch: number } } | { barrierEpoch: number }
  >();
  expectTypes('A2');
}, 60_000);

it('A5 policy publication returns the actual owner observation on every successful barrier reply', () => {
  type Success = Extract<WorkerBarrierReply, { ok: true }> & { barrierKind: 'policy-publication' };
  // Permit either a nested result or a flattened observation, never an optional receipt.
  type PolicyFields = {
    [K in keyof Success]-?: Success[K] extends RuntimePolicyPublicationResult ? K : never;
  };
  type Observed = Success extends RuntimePolicyPublicationResult
    ? true
    : [PolicyFields[keyof Success]] extends [never]
      ? false
      : true;
  expectTypeOf<Success>().not.toBeNever();
  expectTypeOf<Observed>().toEqualTypeOf<true>();
  expectTypes('A5');
}, 60_000);

it('A8 owns ArrayBuffer bytes without calling caller slice or byte-view getters', () => {
  const plain = Uint8Array.of(7);
  const ordinary = freezeCoreWriteCommand({ ...entry(), payload: plain });
  plain[0] = 8;
  expect(projectFrozenCommandPayloadCopy(ordinary)[0]).toBe(7);
  const input = new ArrayBuffer(1);
  const source = new Uint8Array(input);
  source[0] = 7;
  let calls = 0;
  Object.defineProperty(input, 'slice', {
    value: () => {
      calls++;
      return input;
    },
  });
  const view = Uint8Array.of(7);
  Object.defineProperty(view, 'byteLength', {
    get() {
      calls++;
      return 1;
    },
  });
  for (const payload of [input, view]) {
    const capture = () => freezeCoreWriteCommand({ ...entry(), payload });
    let frozen: ReturnType<typeof capture>;
    try {
      frozen = capture();
    } catch (error) {
      // Either reject a customized buffer at the boundary or use intrinsic accessors.
      expect(error).toBeInstanceOf(CoreWriteEntryError);
      continue;
    }
    source[0] = 8;
    view[0] = 8;
    const copy = projectFrozenCommandPayloadCopy(frozen);
    expect.soft(new Uint8Array(copy)[0]).toBe(7);
    source[0] = 7;
    view[0] = 7;
  }
  expect(calls).toBe(0);
});

it('A9 charges metadata and payload to one total entry budget', () => {
  const request = {
    ...entry(),
    originalKey: { ...originalKey, key: 'k'.repeat(350) },
    payload: 'a'.repeat(450),
  };
  expect(() => freezeCoreWriteCommand({ ...request, caps: { maxTotalBytes: 2048 } })).not.toThrow();
  expect
    .soft(() => freezeCoreWriteCommand({ ...request, caps: { maxTotalBytes: 768 } }))
    .toThrow(expect.objectContaining({ code: 'cap_exceeded' }));
  const oversized = {
    ...entry(),
    payload: {},
    operation: 'x'.repeat(300),
    caps: { maxStringBytes: 64 },
  };
  expect(() => Reflect.apply(freezeCoreWriteCommand, undefined, [oversized])).toThrow(
    CoreWriteEntryError
  );
});

it('A11 requires tenure on a schema-valid first empty Sync sent through core-journal', () => {
  const request = { ...entry(), family: 'host-desired-objects' as const, payload: emptySync() };
  expect(freezeCoreWriteCommand({ ...request, expectedTenure: tenure }).expectedTenure).toEqual(
    tenure
  );
  expect(() => freezeCoreWriteCommand(request)).toThrow(
    expect.objectContaining({ code: 'missing_tenure' })
  );
});

it('A12 keeps unknown Audit evidence and never classifies a committed Audit as not started', () => {
  const ack: CommandFinalAck = {
    hostIncarnation: 'host-0#1',
    commandId: 17,
    operation: 'core-journal',
    originalKey,
    decisionState: 'NOT_COMMITTED',
    stages: [],
    productWritten: false,
    auditWritten: 'unknown',
    observedAtMs: nowMonotonicMs(),
  };
  const refused = {
    outcomeClass: 'refused',
    provedNotCommitted: true,
    productWritten: false,
    auditWritten: false,
    domainCode: 'conflict',
    message: 'conflict',
  } as const;
  const uncertain = buildCoreWriteFailureResult({ originalKey, ack, candidate: refused }).outcome;
  expect
    .soft(uncertain)
    .toMatchObject({ outcomeClass: 'unknown', originalKey, auditWritten: 'unknown' });
  expect.soft(projectOutcomeForRoute('objects-exchange', uncertain).triggerReadback).toBe(true);

  const audited: CommandFinalAck = {
    ...ack,
    auditWritten: true,
    stages: [{ stage: 'refusal-audit', disposition: 'committed', originalKey }],
  };
  expect(
    buildCoreWriteFailureResult({ originalKey, ack: audited, candidate: refused }).outcome
  ).toMatchObject({ outcomeClass: 'refused', auditWritten: true, productWritten: false });
  const contradiction = buildCoreWriteFailureResult({
    originalKey,
    ack: audited,
    candidate: {
      outcomeClass: 'temporary',
      provedNotStarted: true,
      selfClearingCause: 'worker-slot-saturated',
      retryableWithinBudget: true,
      detail: 'slot unavailable',
    },
  }).outcome;
  expect.soft(contradiction.outcomeClass).not.toBe('temporary');
  expect(projectOutcomeForRoute('objects-exchange', contradiction).httpStatus).not.toBe(503);
});

it('A14 accepts the same immutable parent deadline and original key without restarting the clock', () => {
  const base = entry();
  const continuation = {
    parentCommandId: 16,
    dependsOnStage: 'outer-core-sql',
    slotKind: 'followup-submission',
  } as const;
  const submit = (sameTime: boolean, sameKey: boolean) =>
    freezeCoreWriteCommand({
      ...base,
      payload: { step: 2 },
      continuation: {
        ...continuation,
        parentDeadline: sameTime ? base.deadline : { ...base.deadline },
        parentOriginalKey: sameKey ? originalKey : { ...originalKey },
      },
    });
  const control = submit(false, false);
  expect(control.deadline).toEqual(base.deadline);
  for (const [sameTime, sameKey] of [
    [true, false],
    [false, true],
    [true, true],
  ] as const) {
    expect.soft(() => submit(sameTime, sameKey)).not.toThrow();
  }
  const child = submit(true, true);
  expect(child.deadline).toEqual(base.deadline);
  expect(child.originalKey).toEqual(originalKey);
});

it('A15 projects real transferable ArrayBuffer content and preserves the scalar frame', () => {
  const text = '{"stage":"revoke-challenges"}';
  const input = frameControlScalarText(text);
  const payload = {
    operation: 'communication-owner',
    database: 'communication',
    openingRequestId: 3,
    stage: 'revoke-challenges',
    input,
    content: new TextEncoder().encode(text).buffer,
  } as const;
  const frozen = freezeCoreWriteCommand({
    ...entry(),
    family: 'communication',
    operation: payload.operation,
    owner: { ...owner, kind: 'communication', databaseKey: payload.database },
    payload,
  });
  const copy = projectFrozenCommandPayloadCopy(frozen);
  expect.soft(copy.content).toBeInstanceOf(ArrayBuffer);
  const delivered = structuredClone(copy, { transfer: [copy.content] });
  expect(readControlScalarText(delivered.input, delivered.content)).toBe(text);
  expect(copy.content.byteLength).toBe(0);
  expect(readControlScalarText(input, projectFrozenCommandPayloadCopy(frozen).content)).toBe(text);
  expectTypeOf(frozen.payload.content).not.toExtend<ArrayBuffer>();
  expectTypeOf(copy.content).toExtend<ArrayBuffer>();
  expectTypes('A15');
}, 60_000);

it('A16 preserves successful operation replies even when the protocol groups operation names', () => {
  type Ok<Op extends string> = ControlWorkerReply & { status: 'ok'; operation: Op };
  expectTypeOf<Ok<'worker-control-evidence'>>().toExtend<
    CoreWriteOperationOkReply<'worker-control-evidence'>
  >();
  expectTypeOf<Ok<'products'>>().toExtend<CoreWriteOperationOkReply<'products'>>();
  expectTypeOf<Ok<'publication'>>().toExtend<CoreWriteOperationOkReply<'publication'>>();
  type Group = 'worker-control-evidence' | 'products' | 'publication';
  type Missing = {
    [K in Group]: [CoreWriteOperationOkReply<K>] extends [never] ? K : never;
  }[Group];
  expectTypeOf<Missing>().toBeNever();
  expectTypeOf<CoreWriteOperationOkReply<'publication'>>().toExtend<{ operation: 'publication' }>();
  expectTypeOf<CoreWriteOperationOkReply<'core-journal'>>().toExtend<Ok<'core-journal'>>();
  expectTypes('A16');
}, 60_000);

it('A17 can return a successful unchanged Sync with productWritten false and its original result', () => {
  type Reply = CoreWriteOperationOkReply<'core-journal'>;
  type Success = Extract<CoreWriteSubmitResult<Reply>, { ok: true }>;
  type Written = Success['ack']['productWritten'];
  expectTypeOf<Success['value']>().toEqualTypeOf<Reply>();
  expectTypeOf<false>().toExtend<Written>();
  expectTypeOf<true>().toExtend<Written>();
  expectTypeOf<'unknown'>().not.toExtend<Written>();
  expectTypes('A17');
}, 60_000);

it('C2a addition 2 seals OPEN and REVOKED only as NOT_COMMITTED', () => {
  for (const start of ['OPEN', 'REVOKED'] as const) {
    for (const end of ['UNKNOWN', 'COMMITTED', 'NOT_COMMITTED'] as const) {
      const cell = createCommandDecisionCell();
      if (start === 'REVOKED') expect(tryMainRevoke(cell).revoked).toBe(true);
      if (end === 'NOT_COMMITTED') {
        expect(sealDecisionFinal(cell, start, end)).toBe(true);
        expect(readDecisionWord(cell).state).toBe(end);
        continue;
      }
      // Invalid transitions can be rejected by throwing or returning false.
      let result: unknown = false;
      try {
        result = Reflect.apply(sealDecisionFinal, undefined, [cell, start, end]);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
      }
      expect.soft(result, `${start} -> ${end}`).toBe(false);
      expect.soft(readDecisionWord(cell).state).toBe(start);
    }
  }
  const decided = createCommandDecisionCell();
  expect(tryWorkerDecide(decided).won).toBe(true);
  expect(sealDecisionFinal(decided, 'DECIDING', 'UNKNOWN')).toBe(true);
});
