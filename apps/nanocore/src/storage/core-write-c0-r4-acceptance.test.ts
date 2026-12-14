import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { API } from 'typescript/unstable/sync';
import { expect, expectTypeOf, it } from 'vitest';
import { CONTROL_WORKER_VERSION } from './control-store-worker-protocol.js';
import {
  CoreWriteEntryError,
  type FrozenBytesSummary,
  type FrozenPublicPayload,
  freezeCoreWriteCommand,
  projectFrozenCommandPayloadCopy,
} from './core-write-command.js';
import { createCommandDecisionCell, type DecisionCellRef } from './core-write-decision-word.js';
import { isCoreWriteWireCommandEnvelope } from './core-write-ports.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';

const MiB = 1024 * 1024;
const originalKey = { kind: 'receipt', scope: 'core', key: 'r4' } as const;

function request(payload: Uint8Array, maxByteLength: number) {
  return {
    family: 'core-journal',
    operation: 'core-journal',
    commandId: 17,
    owner: { kind: 'server', ownerId: 'core', databaseKey: 'core', openingGeneration: 1 },
    originalKey,
    deadline: deadlineFromTimeoutMs(10_000),
    caps: { maxByteLength },
    payload,
  } as const;
}

// Measure the public entry, including the digest. Allocate the fixture and verify
// the result outside the timed interval. A GC can lower the net heap change.
function measureEntry(view: Uint8Array, cap: number) {
  const input = request(view, cap);
  const heap = process.memoryUsage().heapUsed;
  const start = performance.now();
  const result = (() => {
    try {
      return freezeCoreWriteCommand(input);
    } catch (error) {
      if (!(error instanceof CoreWriteEntryError)) throw error;
      return error;
    }
  })();
  const ms = performance.now() - start;
  const heapDelta = process.memoryUsage().heapUsed - heap;

  if (cap < view.byteLength) {
    expect(result).toBeInstanceOf(CoreWriteEntryError);
    expect(result).toMatchObject({ code: 'cap_exceeded' });
  } else {
    if (result instanceof CoreWriteEntryError) throw result;
    const expected = Buffer.from(view);
    view.fill(0);
    const copy = projectFrozenCommandPayloadCopy(result);
    expect(copy).toBeInstanceOf(Uint8Array);
    expect(expected.equals(copy)).toBe(true);
    view.set(expected);
  }
  return { ms, heapDelta };
}

it('A18 bounds rejection and copying of a 1 MiB view and refuses an own getter without calling it', () => {
  const backing = new Uint8Array(MiB + 32);
  const view = backing.subarray(16, 16 + MiB);
  view.fill(0x37);
  view[MiB - 1] = 0x45;

  const overridden = Uint8Array.of(1, 2);
  let calls = 0;
  Object.defineProperty(overridden, 'byteLength', {
    get() {
      calls++;
      return 1;
    },
  });
  expect(() => freezeCoreWriteCommand(request(overridden, 64))).toThrow(CoreWriteEntryError);
  expect(calls).toBe(0);

  // Warm both entry paths. Require two paired observations within both bounds,
  // allowing one scheduling pause or collection in each group.
  measureEntry(view.subarray(0, 128), 64);
  measureEntry(view.subarray(0, 128), 128);
  for (const [cap, maxMs, maxHeap] of [
    [64, 10, MiB],
    [MiB, 40, 16 * MiB],
  ] as const) {
    const samples = Array.from({ length: 3 }, () => measureEntry(view, cap));
    const label = `A18 cap=${cap}, limits <${maxMs} ms and <${maxHeap} heap bytes`;
    const readings = samples.map(({ ms, heapDelta }) => `${ms.toFixed(2)} ms / ${heapDelta} B`);
    const within = samples.filter((s) => s.ms < maxMs && s.heapDelta < maxHeap);
    expect.soft(within.length, `${label}: ${readings.join(', ')}`).toBeGreaterThanOrEqual(2);
  }
});

// NanoCore's default project excludes *.test.ts. Give TypeScript 7 this one
// additional root in memory so plain Vitest runs the type assertions too.
function checkAcceptanceTypes() {
  const file = fileURLToPath(import.meta.url);
  const root = resolve(dirname(file), '../..');
  const config = join(root, 'tsconfig.c0-r4-acceptance.json');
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
    if (!program?.getSourceFile(file)) throw new Error('Missing acceptance file in type check');
    const source = readFileSync(file, 'utf8');
    const issues = program.getSemanticDiagnostics(file).map((error) => {
      const line = source.slice(0, error.pos).split('\n').length;
      return `TS${error.code} line ${line}: ${error.text}`;
    });
    expect(issues, issues.join('\n')).toEqual([]);
  } finally {
    api.close();
  }
}

it('A19 preserves readonly named fields, projects binary fields to summaries and keeps tuple positions', () => {
  interface Input {
    count: number;
    content: ArrayBuffer;
    view: Uint8Array;
  }
  type Public = FrozenPublicPayload<Input>;
  function checkReadonly(value: Public) {
    // @ts-expect-error A frozen named interface must not allow this assignment.
    value.count = 2;
  }
  void checkReadonly;
  expectTypeOf<Public['content']>().toEqualTypeOf<FrozenBytesSummary>();
  expectTypeOf<Public['view']>().toEqualTypeOf<FrozenBytesSummary>();
  type Pair = FrozenPublicPayload<readonly [id: number, content: ArrayBuffer]>;
  expectTypeOf<Pair[0]>().toEqualTypeOf<number>();
  expectTypeOf<Pair[1]>().toEqualTypeOf<FrozenBytesSummary>();
  expectTypeOf<Pair['length']>().toEqualTypeOf<2>();
  checkAcceptanceTypes();
});

it('A20 accepts a valid decision cell and rejects empty, misaligned and out-of-range cells', () => {
  const good = createCommandDecisionCell(60n);
  const wire = {
    kind: 'core-write-command',
    protocolVersion: CONTROL_WORKER_VERSION,
    hostIncarnation: 'host-0#1',
    id: 17,
    operation: 'core-journal',
    portKind: 'ordinary',
    crossPortOrder: { causalLaneKey: 'core', barrierEpoch: 1 },
    originalKey,
    inputDigest: 'd'.repeat(64),
    deadline: deadlineFromTimeoutMs(10_000),
    expectedTenure: null,
    stagePlan: null,
    command: { operation: 'core-journal', database: 'core' },
  };
  function accepts(decisionCell: DecisionCellRef) {
    return isCoreWriteWireCommandEnvelope(structuredClone({ ...wire, decisionCell }));
  }
  expect(good.buffer.byteLength).toBe(8);
  expect(good.index).toBe(0);
  expect(accepts(good)).toBe(true);
  for (const [length, index] of [
    [0, 0],
    [9, 0],
    [8, 1],
    [16, 2],
    [16, 3],
  ] as const) {
    const buffer = new SharedArrayBuffer(length);
    // Keep the valid first word even for the nine-byte backing.
    if (length >= 8) new Uint8Array(buffer).set(new Uint8Array(good.buffer));
    expect
      .soft(accepts({ ...good, buffer, index }), `A20 bytes=${length}, index=${index}`)
      .toBe(false);
  }
});
