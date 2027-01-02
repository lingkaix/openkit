import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextEventLoopTurn } from 'node:timers/promises';
import {
  type WorkerCanonicalEventRecord,
  WorkerObservationDataEmissionSchema,
} from '@openkit/worker-protocol';
import { expect, it } from 'vitest';
import {
  emitRuntimeFact,
  type NativeCaptureSource,
  NativeRuntimeCapture,
  ParentRuntimeCapture,
  RUNTIME_FRAME_MAX_BYTES,
  RuntimeJsonlReader,
  type RuntimeObservation,
  RuntimeSemanticCapture,
} from './runtime-capture.js';
import { WorkerTranscriptWriter } from './transcript.js';

it('keeps an admitted empty body as expected zero bytes with zero chunks', async () => {
  const records: RuntimeObservation[] = [];
  await emitRuntimeFact(
    {
      packageSnapshotId: 'aep_empty',
      captureCoverage: { scope: 'server', value: 'on' },
      credentialValues: [],
      emit: async (record, body) => {
        records.push(record);
        expect(body).toEqual(Buffer.alloc(0));
      },
    },
    { sourceRef: 'source', sourceSequence: 0 },
    {
      kind: 'assistant',
      runtimeOriginRef: null,
      phase: 'completed',
      messageRef: 'message',
      representation: 'snapshot',
    },
    { bytes: Buffer.alloc(0), mediaType: 'text/plain', boundary: 'runtime.assistant.text' }
  );
  expect(records[0]?.content).toMatchObject({ state: 'expected', bytes: 0, chunkCount: 0 });
});

it('reports the parser bound immediately without publishing a prefix as a complete frame', async () => {
  const frames: Array<{ bytes: Uint8Array | null; failure?: string }> = [];
  const reader = new RuntimeJsonlReader(async (bytes, _sequence, failure) => {
    frames.push({ bytes, ...(failure ? { failure } : {}) });
  });
  await reader.write(Buffer.alloc(RUNTIME_FRAME_MAX_BYTES + 1, 120));
  expect(frames).toEqual([{ bytes: null, failure: 'limit-exceeded' }]);
  await reader.write(Buffer.from('\n{"type":"next"}\n'));
  await reader.finish();
  expect(frames).toHaveLength(2);
  expect(Buffer.from(frames[1]!.bytes!).toString()).toBe('{"type":"next"}\n');
});

it('acknowledges metadata before exact content chunks without copying restricted bytes into events.jsonl', async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), 'worker-observation-'));
  const accepted: WorkerCanonicalEventRecord[] = [];
  const body = Buffer.from(`  ${'💡 tool result\n'.repeat(9000)}  `);
  const writer = new WorkerTranscriptWriter({
    lineage: {
      workspaceId: 'ws_00000000-0000-796a-8af7-97608a790532',
      threadId: 'th_00000000-0000-7264-9729-c1391de4f71e',
      turnId: 'tu_00000000-0000-721a-a80b-ea39a8900478',
      launchId: 'launch_00000000-0000-7645-9bc1-276baec9cf48',
      packageSnapshotId: 'aep_test',
    },
    sessionDir,
    appendEvent: async (record) => {
      if (record.event.type === 'observation.content.chunk') {
        expect(accepted[0]?.event.type).toBe('observation.recorded');
      }
      accepted.push(record);
    },
  });
  try {
    await writer.writeObservation(
      {
        observationId: 'obs_test',
        sourceRef: 'stream_0',
        sourceSequence: 0,
        observedAt: '2026-09-22T00:00:00.000Z',
        fact: {
          kind: 'assistant',
          runtimeOriginRef: `rto_${'a'.repeat(24)}`,
          messageRef: 'message_0',
          phase: 'completed',
          representation: 'snapshot',
        },
        content: {
          state: 'expected',
          mediaType: 'text/plain',
          boundary: 'runtime.assistant.text',
          bytes: body.length,
          sha256: `sha256:${createHash('sha256').update(body).digest('hex')}`,
          chunkCount: Math.ceil(body.length / (48 * 1024)),
        },
      },
      body
    );
    const chunks = accepted.slice(1).map((record) => {
      const data = record.event.data as { data: string; byteOffset: number; chunkIndex: number };
      expect(data.byteOffset).toBe(data.chunkIndex * 48 * 1024);
      const decoded = Buffer.from(data.data, 'base64');
      expect(decoded.length).toBeLessThanOrEqual(48 * 1024);
      return decoded;
    });
    expect(Buffer.concat(chunks)).toEqual(body);
    expect(accepted.map((record) => record.sequence)).toEqual(accepted.map((_, index) => index));
    const local = await readFile(join(sessionDir, 'events.jsonl'), 'utf8');
    expect(local).toContain('observation.recorded');
    expect(local).not.toContain('observation.content.chunk');
    expect(local).not.toContain('tool result');
    expect(local.trim().split('\n')).toHaveLength(1);
  } finally {
    await rm(sessionDir, { recursive: true, force: true });
  }
});

/** Exercises the shared live parent collector with synthetic admitted assistant events. */
function streamingFixture(credentialValues: string[] = [], value: 'on' | 'off' = 'on') {
  const received: Array<{ record: RuntimeObservation; body?: Uint8Array }> = [];
  const capture = new ParentRuntimeCapture(
    {
      packageSnapshotId: 'aep_stream',
      captureCoverage: { scope: 'server', value },
      credentialValues,
      emit: async (record, body) => {
        received.push({ record, ...(body ? { body: Buffer.from(body) } : {}) });
      },
    },
    async (event, emit) => {
      for (const text of event.texts as string[])
        await emit(
          {
            kind: 'assistant',
            runtimeOriginRef: null,
            messageRef: 'message',
            phase: event.done ? 'completed' : 'updated',
            representation: event.done ? 'snapshot' : 'delta',
          },
          { bytes: Buffer.from(text), mediaType: 'text/plain', boundary: 'runtime.assistant.text' }
        );
    }
  );
  return {
    capture,
    received,
    write: (texts: string[], done = false) =>
      capture.writeStdout(Buffer.from(`${JSON.stringify({ texts, done })}\n`)),
  };
}

it('holds split credentials and sibling fields until the whole message can be rejected', async () => {
  for (const mode of ['deltas', 'siblings'] as const) {
    const f = streamingFixture(['known-secret-value']);
    if (mode === 'deltas') {
      await f.write(['known-']);
      expect(f.received.some(({ body }) => body)).toBe(false);
      expect(f.received.some(({ record }) => record.fact.kind === 'assistant')).toBe(true);
      await f.write(['secret-value']);
      await f.write(['known-secret-value'], true);
    } else await f.write(['known-', 'secret-value'], true);
    await f.capture.finalize();
    expect(f.received.some(({ body }) => body)).toBe(false);
    expect(
      f.received.some(
        ({ record }) =>
          record.content.state === 'unavailable' && record.content.reason === 'credential-excluded'
      )
    ).toBe(true);
  }
});

it('publishes exact original deltas and snapshot only after admission, with stable descriptors', async () => {
  const f = streamingFixture();
  const delta = '  💡\n';
  await f.write([delta]);
  expect(f.received.some(({ body }) => body)).toBe(false);
  const initial = f.received.find(({ record }) => record.fact.kind === 'assistant')!.record;
  await f.write([`${delta}done`], true);
  const published = f.received.filter(({ body }) => body);
  expect(published.map(({ body }) => Buffer.from(body!).toString())).toEqual([
    delta,
    `${delta}done`,
  ]);
  expect(published[0]!.record).toEqual(initial);
  await f.capture.finalize();
});

it('scans an interrupted prefix before publishing it and marks the interruption explicitly', async () => {
  const f = streamingFixture();
  await f.write(['unfinished 💡']);
  await f.capture.invalidate();
  expect(
    f.received.filter(({ body }) => body).map(({ body }) => Buffer.from(body!).toString())
  ).toEqual(['unfinished 💡']);
  expect(f.received.some(({ record }) => record.fact.phase === 'interrupted')).toBe(true);
  const rejected = streamingFixture(['known-secret-value']);
  await rejected.write(['known-']);
  await rejected.write(['secret-value']);
  await rejected.capture.invalidate();
  expect(rejected.received.some(({ body }) => body)).toBe(false);
  expect(
    rejected.received.some(
      ({ record, body }) =>
        record.fact.kind === 'assistant' &&
        record.fact.phase === 'interrupted' &&
        body === undefined
    )
  ).toBe(true);
});

it('keeps an interrupted outcome after early rejection drained the expected anchors', async () => {
  const f = streamingFixture(['known-secret-value']);
  await f.write(['safe prefix']);
  await f.write(['known-secret-value']);
  expect(
    f.received.some(
      ({ record }) =>
        record.content.state === 'unavailable' && record.content.expectedObservationId !== undefined
    )
  ).toBe(true);
  expect(f.received.some(({ body }) => body)).toBe(false);
  await f.capture.invalidate();
  expect(
    f.received.some(
      ({ record, body }) =>
        record.fact.kind === 'assistant' &&
        record.fact.phase === 'interrupted' &&
        body === undefined
    )
  ).toBe(true);
});

it('rejects decoded JSON credentials including escaped keys and sibling string values', async () => {
  for (const text of [
    '{"value":"known-\\u0073ecret-value"}',
    '{"a":"known-","b":"secret-value"}',
    '{"\\u0061pi_key":"value"}',
  ]) {
    const received: Array<{ record: RuntimeObservation; body?: Uint8Array }> = [];
    await emitRuntimeFact(
      {
        packageSnapshotId: 'aep_json',
        captureCoverage: { scope: 'server', value: 'on' },
        credentialValues: ['known-secret-value'],
        emit: async (record, body) => {
          received.push({ record, ...(body ? { body } : {}) });
        },
      },
      { sourceRef: 'source', sourceSequence: 0 },
      { kind: 'tool', runtimeOriginRef: null, callRef: 'call', phase: 'started' },
      {
        bytes: Buffer.from(text),
        mediaType: 'application/json',
        boundary: 'runtime.tool.arguments',
      }
    );
    expect(received[0]!.body).toBeUndefined();
    expect(received[0]!.record.content).toEqual({
      state: 'unavailable',
      reason: 'credential-excluded',
    });
  }
});

it('keeps capture off body-free and rejects a semantic unit over the existing ceiling', async () => {
  const off = streamingFixture([], 'off');
  await off.write(['first']);
  await off.write(['second'], true);
  await off.capture.finalize();
  expect(off.received.some(({ body }) => body)).toBe(false);
  expect(
    off.received
      .filter(({ record }) => record.fact.kind === 'assistant')
      .map(({ record }) => record.content.state)
  ).toEqual(['off', 'off']);
  const f = streamingFixture();
  await f.write(['x'.repeat(RUNTIME_FRAME_MAX_BYTES / 2)]);
  await f.write(['x'.repeat(RUNTIME_FRAME_MAX_BYTES / 2)]);
  await f.write(['overflow'], true);
  expect(f.received.some(({ body }) => body)).toBe(false);
  expect(f.received.some(({ record }) => record.fact.reason === 'limit-exceeded')).toBe(true);
  expect(
    f.received.some(
      ({ record }) =>
        record.content.state === 'unavailable' && record.content.reason === 'truncated'
    )
  ).toBe(true);
});

it('scans decoded tool result strings across partial events before any publication', async () => {
  const received: Array<{ record: RuntimeObservation; body?: Uint8Array }> = [];
  const capture = new RuntimeSemanticCapture({
    packageSnapshotId: 'aep_tool',
    captureCoverage: { scope: 'server', value: 'on' },
    credentialValues: ['known-secret-value'],
    emit: async (record, body) => {
      received.push({ record, ...(body ? { body } : {}) });
    },
  });
  for (const [index, text] of ['known-', 'secret-value'].entries()) {
    await capture.emit(
      'source',
      {
        kind: 'tool',
        runtimeOriginRef: null,
        callRef: 'call',
        phase: index ? 'completed' : 'updated',
      },
      {
        bytes: Buffer.from(JSON.stringify({ text })),
        mediaType: 'application/json',
        boundary: 'runtime.tool.result',
      }
    );
    await capture.flushCompleted();
  }
  expect(received.some(({ body }) => body)).toBe(false);
  expect(
    received.some(
      ({ record }) =>
        record.content.state === 'unavailable' && record.content.reason === 'credential-excluded'
    )
  ).toBe(true);
});

it('anchors every rejected tool observation to its exact expected boundary despite a shared call reference', async () => {
  const received: Array<{ record: RuntimeObservation; body?: Uint8Array }> = [];
  const capture = new RuntimeSemanticCapture({
    packageSnapshotId: 'aep_tool_anchor',
    captureCoverage: { scope: 'server', value: 'on' },
    credentialValues: ['known-secret-value'],
    emit: async (record, body) => {
      received.push({ record, ...(body ? { body } : {}) });
    },
  });
  for (const boundary of ['runtime.tool.arguments', 'runtime.tool.result'] as const) {
    for (const [index, text] of ['known-', 'secret-value'].entries()) {
      await capture.emit(
        'source',
        {
          kind: 'tool',
          runtimeOriginRef: null,
          callRef: 'same-call',
          phase: index ? 'completed' : 'updated',
        },
        {
          bytes: Buffer.from(JSON.stringify({ text })),
          mediaType: 'application/json',
          boundary,
        }
      );
    }
  }
  await capture.flushCompleted();
  expect(received.some(({ body }) => body)).toBe(false);
  const expected = received.filter(({ record }) => record.content.state === 'expected');
  expect(expected.map(({ record }) => record.content)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ boundary: 'runtime.tool.arguments' }),
      expect.objectContaining({ boundary: 'runtime.tool.result' }),
    ])
  );
  expect(expected).toHaveLength(4);
  const unavailable = received.filter(
    ({ record }) =>
      record.content.state === 'unavailable' && record.content.reason === 'credential-excluded'
  );
  expect(unavailable).toHaveLength(4);
  expect(
    unavailable
      .map(({ record }) =>
        record.content.state === 'unavailable'
          ? (record.content as { expectedObservationId?: string }).expectedObservationId
          : undefined
      )
      .sort()
  ).toEqual(expected.map(({ record }) => record.observationId).sort());
});

it('carries expected-only metadata through the real transcript writer before a unit completes', async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), 'worker-held-observation-'));
  const accepted: WorkerCanonicalEventRecord[] = [];
  const writer = new WorkerTranscriptWriter({
    lineage: {
      workspaceId: 'ws_00000000-0000-796a-8af7-97608a790532',
      threadId: 'th_00000000-0000-7264-9729-c1391de4f71e',
      turnId: 'tu_00000000-0000-721a-a80b-ea39a8900478',
      launchId: 'launch_00000000-0000-7645-9bc1-276baec9cf48',
      packageSnapshotId: 'aep_test',
    },
    sessionDir,
    appendEvent: async (record) => {
      accepted.push(record);
    },
  });
  const capture = new RuntimeSemanticCapture({
    packageSnapshotId: 'aep_test',
    captureCoverage: { scope: 'server', value: 'on' },
    credentialValues: [],
    emit: (record, body) => writer.writeObservation(record, body),
  });
  try {
    const fact = {
      kind: 'assistant' as const,
      runtimeOriginRef: null,
      messageRef: 'message',
      representation: 'delta' as const,
    };
    await capture.emit(
      'source',
      { ...fact, phase: 'updated' },
      {
        bytes: Buffer.from('original 💡'),
        mediaType: 'text/plain',
        boundary: 'runtime.assistant.text',
      }
    );
    await capture.flushCompleted();
    expect(accepted.map((record) => record.event.type)).toEqual(['observation.recorded']);
    await capture.emit('source', { ...fact, phase: 'completed' });
    await capture.flushCompleted();
    expect(accepted.map((record) => [record.sequence, record.event.type])).toEqual([
      [0, 'observation.recorded'],
      [1, 'observation.recorded'],
      [2, 'observation.content.chunk'],
    ]);
    const chunk = accepted[2]!.event.data as { data: string };
    expect(Buffer.from(chunk.data, 'base64').toString()).toBe('original 💡');
  } finally {
    await rm(sessionDir, { recursive: true, force: true });
  }
});

/** Native facts use the existing wire envelope; source bytes are not semantic JSON. */
function e1LogFact(start: number, bytes: number, logSource: 'stderr' | 'stdout-log') {
  return {
    kind: 'runtime-log' as const,
    runtimeOriginRef: null,
    coverage: 'collecting' as const,
    native: {
      harness: 'pi',
      authoredVersion: '1.4.0',
      measuredVersion: null,
      imageDigest: null,
      format: 'application/octet-stream',
      preLaunchWatermark: 0,
      range: { start, end: start + bytes },
      observedBytes: bytes,
      retainedBytes: bytes,
      omittedBytes: 0,
      sourceEnded: false,
      logSource,
    },
  };
}

// RET Native Transcripts And Runtime Logs: one selected bound covers both log sources; exact bytes survive.
it('RET E1 shares the selected log allowance across source publications and retry coordinates', async () => {
  const received: Array<{ record: RuntimeObservation; body?: Buffer }> = [];
  const input = {
    packageSnapshotId: 'e1-package',
    captureCoverage: { scope: 'task' as const, value: 'on' as const },
    credentialValues: ['e1-secret-value'],
    nativeLogMaxBytes: 7,
    authoredVersion: '1.4.0',
    emit: async (record: RuntimeObservation, body?: Uint8Array) => {
      received.push({ record, ...(body ? { body: Buffer.from(body) } : {}) });
    },
  };
  const secretReceived: Uint8Array[] = [];
  const secret = new RuntimeSemanticCapture({
    ...input,
    emit: async (_record, bytes) => {
      if (bytes) secretReceived.push(bytes);
    },
  });
  await secret.emit('split-secret', e1LogFact(0, 10, 'stderr'), {
    bytes: Buffer.from('e1-secret-'),
    mediaType: 'application/octet-stream',
    boundary: 'native-content-v1',
  } as Parameters<typeof emitRuntimeFact>[3]);
  await secret.emit('split-secret', e1LogFact(10, 5, 'stderr'), {
    bytes: Buffer.from('value'),
    mediaType: 'application/octet-stream',
    boundary: 'native-content-v1',
  } as Parameters<typeof emitRuntimeFact>[3]);
  await secret.interrupt();
  expect(secretReceived).toEqual([]);
  for (const [sourceRef, logSource, bytes] of [
    ['stderr', 'stderr', Buffer.from([0, 0xe2, 0x82, 0xac])],
    ['stdout', 'stdout-log', Buffer.from([0xff, 0x61, 0x62, 0x63, 0x64])],
    ['retry-stderr', 'stderr', Buffer.from('retry must not recharge')],
  ] as const) {
    await emitRuntimeFact(
      input,
      { sourceRef, sourceSequence: 0 },
      e1LogFact(0, bytes.length, logSource),
      {
        bytes,
        mediaType: 'application/octet-stream',
        boundary: 'native-content-v1',
      } as Parameters<typeof emitRuntimeFact>[3]
    );
  }
  expect(Buffer.concat(received.flatMap(({ body }) => (body ? [body] : [])))).toEqual(
    Buffer.from([0, 0xe2, 0x82, 0xac, 0xff, 0x61, 0x62])
  );
  const stdout = received.find(({ record, body }) => record.sourceRef === 'stdout' && body);
  expect(stdout?.record.fact.native).toMatchObject({
    range: { start: 0, end: 3 },
    observedBytes: 5,
    retainedBytes: 3,
    omittedBytes: 2,
  });
  expect(received.some(({ record }) => record.fact.reason === 'limit-exceeded')).toBe(true);
  expect(
    received.filter(({ record, body }) => record.sourceRef === 'retry-stderr' && body)
  ).toEqual([]);
  // Replaying the same coordinate with identical bytes preserves the recorded allowance, while conflicting bytes at the same coordinate are rejected.
  const beforeReplay = received.length;
  await emitRuntimeFact(
    input,
    { sourceRef: 'stderr', sourceSequence: 0 },
    e1LogFact(0, 4, 'stderr'),
    {
      bytes: Buffer.from([0, 0xe2, 0x82, 0xac]),
      mediaType: 'application/octet-stream',
      boundary: 'native-content-v1',
    } as Parameters<typeof emitRuntimeFact>[3]
  );
  expect(received[beforeReplay]?.body).toEqual(Buffer.from([0, 0xe2, 0x82, 0xac]));
  await expect(
    emitRuntimeFact(input, { sourceRef: 'stderr', sourceSequence: 0 }, e1LogFact(0, 4, 'stderr'), {
      bytes: Buffer.from('diff'),
      mediaType: 'application/octet-stream',
      boundary: 'native-content-v1',
    } as Parameters<typeof emitRuntimeFact>[3])
  ).rejects.toThrow('Native log replay content conflict.');
});

// RET Capture Safety / Native Transcripts: missing authority never defaults native capture to an allowance.
it('RET E1 refuses native bytes without selected authority while preserving OFF and secret controls', async () => {
  const received: Array<{ record: RuntimeObservation; body?: Buffer }> = [];
  const emit = async (record: RuntimeObservation, body?: Uint8Array) => {
    received.push({ record, ...(body ? { body: Buffer.from(body) } : {}) });
  };
  const input = {
    packageSnapshotId: 'e1-missing',
    authoredVersion: '1.4.0',
    captureCoverage: { scope: 'task' as const, value: 'on' as const },
    credentialValues: ['e1-secret-value'],
    emit,
  };
  const body = {
    bytes: Buffer.from('safe-native'),
    mediaType: 'application/octet-stream',
    boundary: 'native-content-v1',
  } as Parameters<typeof emitRuntimeFact>[3];
  await emitRuntimeFact(
    input,
    { sourceRef: 'missing-authority', sourceSequence: 0 },
    e1LogFact(0, 11, 'stderr'),
    body
  );
  expect(received.some(({ body }) => body)).toBe(false);
  expect(received.some(({ record }) => record.content.state === 'unavailable')).toBe(true);
  received.length = 0;
  await emitRuntimeFact(
    { ...input, captureCoverage: { scope: 'task', value: 'off' } },
    { sourceRef: 'off', sourceSequence: 0 },
    e1LogFact(0, 11, 'stderr'),
    body
  );
  expect(received.map(({ record }) => record.content.state)).toEqual(['off']);
  expect(received.some(({ body }) => body)).toBe(false);
  const split = streamingFixture(['e1-secret-value']);
  await split.write(['e1-secret-']);
  await split.write(['value'], true);
  await split.capture.finalize();
  expect(split.received.some(({ body }) => body)).toBe(false);
  expect(
    split.received.some(
      ({ record }) =>
        record.content.state === 'unavailable' && record.content.reason === 'credential-excluded'
    )
  ).toBe(true);
});

// RET Capture Safety: known credentials split across one semantic unit's chunks never enter native bodies.
it('RET E REVIEW R1 refuses a decoded credential split across valid ACP native updates', async () => {
  const received: Array<{ record: RuntimeObservation; body?: Buffer }> = [];
  const capture = new NativeRuntimeCapture({
    packageSnapshotId: 'e-review-acp-package',
    captureCoverage: { scope: 'task', value: 'on' },
    nativeLogMaxBytes: 16 * 1024 * 1024,
    authoredVersion: '0.2.1-rc.5',
    credentialValues: ['ret-e-synthetic-credential'],
    emit: async (record, body) => {
      received.push({
        record: WorkerObservationDataEmissionSchema.parse(record),
        ...(body ? { body: Buffer.from(body) } : {}),
      });
    },
  });
  const source = {
    harness: 'deepseek',
    format: 'deepseek-acp-update-json',
    runtimeOriginRef: null,
  };
  const safeBytes = Buffer.from(
    '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ordinary output"}}'
  );
  await capture.write('independent-native-source', safeBytes, source);
  for (const text of ['ret-e-', 'synthetic-credential']) {
    const update = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
    };
    await capture.write('deepseek-source:native', Buffer.from(JSON.stringify(update)), source);
  }
  await capture.finish();
  // Compare bytes before parsing; rejecting one source must preserve independently safe content.
  expect(
    Buffer.concat(
      received.flatMap(({ record, body }) =>
        record.sourceRef === 'independent-native-source' && body ? [body] : []
      )
    )
  ).toEqual(safeBytes);
  expect
    .soft(
      received.flatMap(({ record, body }) =>
        record.sourceRef === 'deepseek-source:native' && body ? [body] : []
      )
    )
    .toEqual([]);
  expect
    .soft(
      received.some(
        ({ record }) =>
          record.sourceRef === 'deepseek-source:native' &&
          record.content.state === 'unavailable' &&
          record.content.reason === 'credential-excluded'
      )
    )
    .toBe(true);
});

it('services the event loop during a burst of native capture and preserves the captured bytes', async () => {
  const retained: Uint8Array[] = [];
  const capture = new NativeRuntimeCapture({
    packageSnapshotId: 'pi-stream-package',
    captureCoverage: { scope: 'task', value: 'on' },
    nativeLogMaxBytes: 16 * 1024 * 1024,
    credentialValues: ['example-session-credential'],
    emit: async (_record, body) => {
      if (body) retained.push(body);
    },
  });
  const source = { harness: 'pi', format: 'pi-sdk-event-json', runtimeOriginRef: null };
  const frames = Array.from({ length: 80 }, (_, index) =>
    Buffer.from(
      JSON.stringify({
        type: 'message_update',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: `Checking ledger row ${index}.\nThe totals agree.` }],
        },
      })
    )
  );
  const burst = Promise.all(frames.map((frame) => capture.write('pi-channel', frame, source)));
  const callback = nextEventLoopTurn('event-loop');
  const first = await Promise.race([burst.then(() => 'capture'), callback]);
  await burst;
  await capture.finish();

  expect(first).toBe('event-loop');
  expect(Buffer.concat(retained)).toEqual(Buffer.concat(frames));
});

// RET Native Transcripts And Runtime Logs: arbitrary log bytes and non-JSON escapes survive unchanged.
it('RET E REVIEW R4 preserves an ordinary Windows path and malformed escapes without a scanner crash', async () => {
  for (const text of [String.raw`C:\Temp\report.txt`, String.raw`not JSON: \u12XZ \Q \q literal`]) {
    const received: Array<{ record: RuntimeObservation; body?: Buffer }> = [];
    const capture = new NativeRuntimeCapture({
      packageSnapshotId: 'e-review-log-package',
      captureCoverage: { scope: 'task', value: 'on' },
      nativeLogMaxBytes: 16 * 1024 * 1024,
      authoredVersion: '1.4.0',
      credentialValues: ['ret-e-synthetic-credential'],
      emit: async (record, body) => {
        received.push({
          record: WorkerObservationDataEmissionSchema.parse(record),
          ...(body ? { body: Buffer.from(body) } : {}),
        });
      },
    });
    const bytes = Buffer.from(text);
    const failure = await capture
      .write('ordinary-log', bytes, {
        harness: 'pi',
        format: 'application/octet-stream',
        runtimeOriginRef: null,
        logSource: 'stderr',
      })
      .then(() => capture.finish())
      .then(
        () => null,
        (error: unknown) => error
      );
    expect.soft(failure).toBeNull();
    expect.soft(Buffer.concat(received.flatMap(({ body }) => (body ? [body] : [])))).toEqual(bytes);
    expect.soft(received.some(({ record }) => record.fact.coverage === 'unavailable')).toBe(false);
  }
});

// RET Native Transcripts And Runtime Logs: explicit truncation and safety refusal have distinct causes.
it('RET E r2 REVIEW R2 keeps a limit-only native hold labelled as a limit through finalization', async () => {
  const received: Array<{ record: RuntimeObservation; body?: Buffer }> = [];
  const capture = new NativeRuntimeCapture({
    packageSnapshotId: 'e-r2-limit-package',
    captureCoverage: { scope: 'task', value: 'on' },
    nativeLogMaxBytes: 16 * 1024 * 1024,
    authoredVersion: '0.2.1-rc.5',
    credentialValues: ['ret-e-synthetic-credential'],
    emit: async (record, body) => {
      received.push({
        record: WorkerObservationDataEmissionSchema.parse(record),
        ...(body ? { body: Buffer.from(body) } : {}),
      });
    },
  });
  // This incomplete prefix can require a bounded hold, but it is not the known credential.
  await capture.write(
    'limit-only-source',
    Buffer.from(
      JSON.stringify({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'ret-e-' },
        padding: 'x'.repeat(16 * 1024 * 1024),
      })
    ),
    { harness: 'deepseek', format: 'deepseek-acp-update-json', runtimeOriginRef: null }
  );
  await capture.finish();
  expect(received.flatMap(({ body }) => (body ? [body] : []))).toEqual([]);
  expect(received.some(({ record }) => record.fact.reason === 'limit-exceeded')).toBe(true);
  expect(
    received.some(
      ({ record }) =>
        record.fact.reason === 'credential-excluded' ||
        (record.content.state === 'unavailable' && record.content.reason === 'credential-excluded')
    )
  ).toBe(false);
}, 30_000);

// Work Data Retention: known injected material stays excluded across escaped carrier boundaries.
it.each([false, true])(
  'withholds an escaped credential registered after construction; late=%s',
  async (late) => {
    const credential = 'a'.repeat(22_000) + 'Z';
    const values: string[] = late ? [] : [credential];
    let publishedBytes = 0;
    let excluded = false;
    const capture = new NativeRuntimeCapture({
      packageSnapshotId: 'live-credential-admission',
      captureCoverage: { scope: 'task', value: 'on' },
      nativeLogMaxBytes: RUNTIME_FRAME_MAX_BYTES,
      authoredVersion: '0.166.0',
      credentialValues: values,
      emit: async (record, body) => {
        publishedBytes += body?.byteLength ?? 0;
        excluded ||=
          record.content.state === 'unavailable' && record.content.reason === 'credential-excluded';
      },
    });
    if (late) values.push(credential);
    const source: NativeCaptureSource = {
      harness: 'codex',
      format: 'application/octet-stream',
      runtimeOriginRef: null,
      logSource: 'stderr',
    };
    const escaped = String.raw`\u0061`.repeat(22_000) + String.raw`\u005a`;
    await capture.write('live-escaped-log', Buffer.from(escaped.slice(0, -1)), source);
    await capture.write('live-escaped-log', Buffer.from(escaped.slice(-1)), source);
    capture.end('live-escaped-log');
    await capture.finish();
    // Boolean-only failure output; do not print material or admitted body fragments.
    expect(publishedBytes === 0).toBe(true);
    expect(excluded).toBe(true);
  },
  30_000
);
