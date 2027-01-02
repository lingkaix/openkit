import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type WorkerCanonicalEventRecord,
  WorkerTranscriptRecordSchema,
  workerObservationSourceRelativePath,
} from '@openkit/worker-protocol';
import { describe, expect, it, vi } from 'vitest';
import { type WorkerLineage, WorkerTranscriptWriter } from './index.js';
import { RUNTIME_CONTENT_CHUNK_BYTES, type RuntimeObservation } from './runtime-capture.js';

const appendControl = vi.hoisted(() => ({
  completed: [] as string[],
  failIf: null as ((data: string) => Error | null) | null,
  holdNext: false,
  release: null as (() => void) | null,
  secondCompleted: null as (() => void) | null,
  settled: null as (() => void) | null,
  total: 0,
}));

function releaseHeldAppend(): void {
  appendControl.release?.();
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();

  return {
    ...actual,
    appendFile: async (...args: Parameters<typeof actual.appendFile>) => {
      const call = ++appendControl.total;

      if (appendControl.holdNext) {
        appendControl.holdNext = false;
        await new Promise<void>((resolve) => {
          appendControl.release = resolve;
        });
      }
      const injectedError = appendControl.failIf?.(String(args[1]));
      if (injectedError) {
        appendControl.settled?.();
        throw injectedError;
      }
      const result = await actual.appendFile(...args).finally(() => appendControl.settled?.());
      appendControl.completed.push(String(args[1]));
      if (call === 2) {
        appendControl.secondCompleted?.();
      }
      return result;
    },
    mkdir: async () => undefined,
  };
});

const lineage: WorkerLineage = {
  launchId: 'launch_00000000-0000-7b9e-b1e6-bde4a0770a73',
  packageSnapshotId: 'aepsnap_worker_1',
  requestId: 'req_worker_1',
  threadId: 'th_00000000-0000-7000-8000-000000000001',
  turnId: 'tu_00000000-0000-70bb-b641-bbcd02b08432',
  workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
};

describe('WorkerTranscriptWriter', () => {
  it('keeps exact producer assertions for nested text parts and terminal data before writing', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-exact-'));
    const writer = new WorkerTranscriptWriter({ lineage, sessionDir });
    await expect(
      writer.writeAssistantMessage({
        status: 'completed',
        parts: [{ type: 'text', text: 'done', futureNote: 'producer typo' } as never],
      })
    ).rejects.toThrow();
    await expect(
      writer.writeTerminalOutcome({
        status: 'completed',
        stopReason: 'completed',
        futureNote: 'producer typo',
      } as never)
    ).rejects.toThrow();
    expect(appendControl.completed.join('')).not.toContain('producer typo');
  });

  it.each(['completed', 'failed'] as const)(
    'contains recorder faults through live delivery and %s terminal writing',
    async (status) => {
      const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-recorder-fault-'));
      const appendEvent = vi.fn(async () => undefined);
      const recorder = vi.fn(() => {
        throw new Error('recorder fault');
      });
      const writer = new WorkerTranscriptWriter({
        lineage,
        sessionDir,
        appendEvent,
        recordLifecycleFact: recorder,
      });
      await expect(writer.writeAndAppendEvent({ type: 'worker.ready' })).resolves.toMatchObject({
        event: { type: 'worker.ready' },
      });
      await writer.drainLiveEvents();
      await expect(
        writer.writeTerminalOutcome({
          status,
          stopReason: status === 'failed' ? 'error' : 'completed',
        })
      ).resolves.toMatchObject({ event: { data: { status } } });
      expect(appendEvent).toHaveBeenCalledTimes(1);
      expect(recorder).toHaveBeenCalledTimes(2);
      expect(readJsonl(join(sessionDir, 'events.jsonl'))).toHaveLength(2);
    }
  );

  it('writes durable event, item and terminal records with lineage', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-worker-shim-'));
    const writer = new WorkerTranscriptWriter({ lineage, sessionDir });

    const readyRecord = await writer.writeAndAppendEvent({
      data: { pid: 123 },
      type: 'worker.ready',
    });
    await writer.writeAssistantMessage({
      parts: [{ text: 'Worker completed the task.', type: 'text' }],
      status: 'completed',
    });
    const terminalRecord = await writer.writeTerminalOutcome({
      status: 'completed',
      stopReason: 'completed',
    });

    const events = readJsonl(join(sessionDir, 'events.jsonl'));
    const items = readJsonl(join(sessionDir, 'items.jsonl'));

    expect(events).toEqual([
      expect.objectContaining({
        lineage,
        event: {
          data: { pid: 123 },
          type: 'worker.ready',
        },
        kind: 'event',
        schemaVersion: 1,
        sequence: 0,
      }),
      expect.objectContaining({
        lineage,
        event: {
          data: {
            evidenceManifestDigests: {},
            status: 'completed',
            stopReason: 'completed',
          },
          type: 'turn.completed',
        },
        kind: 'event',
        schemaVersion: 1,
        sequence: 2,
      }),
    ]);
    expect(items).toEqual([
      expect.objectContaining({
        lineage,
        item: {
          parts: [{ text: 'Worker completed the task.', type: 'text' }],
          status: 'completed',
          type: 'assistant-message',
        },
        kind: 'item',
        schemaVersion: 1,
        sequence: 1,
      }),
    ]);
    for (const record of [...events, ...items]) {
      expect(WorkerTranscriptRecordSchema.safeParse(record).success).toBe(true);
    }
    expect(readyRecord).toEqual(events[0]);
    expect(terminalRecord).toEqual(events.at(-1));
  });

  it('waits for an in-flight event append before writing the terminal record', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-worker-shim-terminal-order-'));
    const writer = new WorkerTranscriptWriter({ lineage, sessionDir });
    appendControl.completed = [];
    appendControl.holdNext = true;
    appendControl.release = null;
    appendControl.total = 0;
    let markSecondCompleted: (() => void) | undefined;
    const secondCompleted = new Promise<void>((resolve) => {
      markSecondCompleted = resolve;
    });
    appendControl.secondCompleted = markSecondCompleted ?? null;

    const eventWrite = writer.writeAndAppendEvent({
      data: { status: 'running' },
      type: 'worker.heartbeat',
    });
    await vi.waitFor(() => expect(appendControl.release).toBeTypeOf('function'));
    const terminalWrite = writer.writeTerminalOutcome({
      status: 'completed',
      stopReason: 'completed',
    });

    for (let turn = 0; turn < 5 && appendControl.total === 1; turn += 1) {
      await Promise.resolve();
    }
    if (appendControl.total === 2) {
      await secondCompleted;
    }
    releaseHeldAppend();
    const terminalRecord = await terminalWrite;
    await eventWrite;

    const events = readJsonl(join(sessionDir, 'events.jsonl'));
    expect(events).toEqual([
      expect.objectContaining({ event: expect.objectContaining({ type: 'worker.heartbeat' }) }),
      expect.objectContaining({ event: expect.objectContaining({ type: 'turn.completed' }) }),
    ]);
    expect(terminalRecord).toEqual(events.at(-1));
  });

  it('does not let delayed live acceptance block the terminal transcript record', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-worker-shim-live-order-'));
    let markLiveStarted: (() => void) | undefined;
    let releaseLive: (() => void) | undefined;
    const liveStarted = new Promise<void>((resolve) => {
      markLiveStarted = resolve;
    });
    const liveRelease = new Promise<void>((resolve) => {
      releaseLive = resolve;
    });
    const writer = new WorkerTranscriptWriter({
      appendEvent: async () => {
        markLiveStarted?.();
        await liveRelease;
      },
      lineage,
      sessionDir,
    });

    const readyWrite = writer.writeAndAppendEvent({ type: 'worker.ready' });
    await liveStarted;
    const terminalWrite = writer.writeTerminalOutcome({
      status: 'completed',
      stopReason: 'completed',
    });

    await terminalWrite;
    expect(readJsonl(join(sessionDir, 'events.jsonl'))).toHaveLength(2);
    releaseLive?.();
    await readyWrite;
  });

  it('keeps local transcript writes available after live rejection', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-worker-shim-live-rejected-'));
    const writer = new WorkerTranscriptWriter({
      appendEvent: async () => {
        throw new Error('Live event rejected.');
      },
      lineage,
      sessionDir,
    });

    await expect(writer.writeAndAppendEvent({ type: 'worker.ready' })).rejects.toThrow(
      'Live event rejected.'
    );
    await expect(
      writer.writeTerminalOutcome({ status: 'completed', stopReason: 'completed' })
    ).resolves.toMatchObject({ event: { type: 'turn.completed' } });

    expect(readJsonl(join(sessionDir, 'events.jsonl'))).toEqual([
      expect.objectContaining({ event: expect.objectContaining({ type: 'worker.ready' }) }),
      expect.objectContaining({ event: expect.objectContaining({ type: 'turn.completed' }) }),
    ]);
  });

  it('settles a pending local observation append before reporting a prior live rejection, without an unhandled failure', async () => {
    // Worker Control Protocol: remote failure must not abandon the separate local append queue.
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-local-drain-'));
    const liveFailure = new Error('Live observation rejected.');
    const appendEvent = vi.fn(async () => {
      throw liveFailure;
    });
    const writer = new WorkerTranscriptWriter({ lineage, sessionDir, appendEvent });
    await expect(writer.writeAndAppendEvent({ type: 'worker.ready' })).rejects.toBe(liveFailure);
    const unhandled: unknown[] = [];
    const observeUnhandled = (error: unknown) => unhandled.push(error);
    process.on('unhandledRejection', observeUnhandled);
    appendControl.holdNext = true;
    appendControl.release = null;
    const localSettled = new Promise<void>((resolve) => {
      appendControl.settled = resolve;
    });
    let settled = false;
    const write = writer
      .writeObservation({
        observationId: 'obs_local_drain',
        sourceRef: 'source_local_drain',
        sourceSequence: 0,
        observedAt: '2026-10-21T00:00:00.000Z',
        fact: {
          kind: 'coverage',
          runtimeOriginRef: null,
          family: 'primary-content',
          coverage: 'off',
        },
        content: { state: 'off' },
      })
      .then(
        () => {
          settled = true;
          return null;
        },
        (error: unknown) => {
          settled = true;
          return error;
        }
      );
    try {
      await vi.waitFor(() => expect(appendControl.release).toBeTypeOf('function'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect.soft(settled).toBe(false);
      expect(readJsonl(join(sessionDir, 'events.jsonl'))).toHaveLength(1);
      // The held real append now fails with ENOENT; no writer promise may leave that failure unobserved.
      rmSync(sessionDir, { recursive: true });
      releaseHeldAppend();
      await localSettled;
      expect(await write).toBeInstanceOf(Error);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(appendEvent).toHaveBeenCalledTimes(1);
    } finally {
      releaseHeldAppend();
      await localSettled;
      await write;
      appendControl.settled = null;
      appendControl.holdNext = false;
      appendControl.release = null;
      process.off('unhandledRejection', observeUnhandled);
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('refuses ordinary events after writeTerminalOutcome seals the transcript without writing to disk', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-sealed-'));
    try {
      const writer = new WorkerTranscriptWriter({ lineage, sessionDir });
      expect(writer.eventTranscriptSealed).toBe(false);

      await writer.writeTerminalOutcome({ status: 'completed', stopReason: 'completed' });
      expect(writer.eventTranscriptSealed).toBe(true);
      expect(writer.liveEventsIncomplete).toBe(false);

      await expect(writer.writeAndAppendEvent({ type: 'worker.ready' })).rejects.toThrow(
        'Worker transcript events are sealed after the terminal outcome.'
      );
      expect(writer.liveEventsIncomplete).toBe(false);
      expect(readJsonl(join(sessionDir, 'events.jsonl'))).toHaveLength(1);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('retains the first stopLiveEvents reason and marks liveEventsIncomplete when sealed writes are attempted', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-stopped-'));
    try {
      const appendEvent = vi.fn(async () => undefined);
      const writer = new WorkerTranscriptWriter({ appendEvent, lineage, sessionDir });
      const firstReason = new Error('first cancellation reason');
      const secondReason = new Error('second cancellation reason');

      writer.stopLiveEvents(firstReason);
      writer.stopLiveEvents(secondReason);
      expect(writer.eventTranscriptSealed).toBe(true);
      expect(writer.liveEventsIncomplete).toBe(false);

      await expect(writer.writeAndAppendEvent({ type: 'worker.ready' })).rejects.toBe(firstReason);
      expect(writer.liveEventsIncomplete).toBe(true);
      await expect(
        writer.writeObservation({
          content: { state: 'off' },
          fact: {
            coverage: 'off',
            family: 'primary-content',
            kind: 'coverage',
            runtimeOriginRef: null,
          },
          observationId: 'obs_stopped',
          observedAt: '2026-10-21T00:00:00.000Z',
          sourceRef: 'source_stopped',
          sourceSequence: 0,
        })
      ).rejects.toBe(firstReason);
      expect(appendEvent).not.toHaveBeenCalled();
      expect(existsSync(join(sessionDir, 'events.jsonl'))).toBe(false);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('drainLiveEvents resolves when stopLiveEvents suppresses a queued event, and still throws a real delivery error', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-drain-stopped-'));
    const failingSessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-drain-real-err-'));
    const reusedSessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-drain-reused-err-'));
    try {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const stopReason = new Error('live output cancelled');
      const writer = new WorkerTranscriptWriter({
        appendEvent: async (record) => {
          if (record.sequence === 0) {
            entered.resolve();
            await release.promise;
          }
        },
        lineage,
        sessionDir,
      });

      const first = writer.writeAndAppendEvent({
        data: { status: 'running' },
        type: 'worker.heartbeat',
      });
      const second = writer.writeAndAppendEvent({
        data: { status: 'running' },
        type: 'worker.heartbeat',
      });
      await entered.promise;
      writer.stopLiveEvents(stopReason);
      expect(writer.liveEventsStopped).toBe(true);
      release.resolve();

      await first;
      await expect(second).rejects.toBe(stopReason);
      expect(writer.liveEventsIncomplete).toBe(true);
      await expect(writer.drainLiveEvents()).resolves.toBeUndefined();

      // A real live-delivery failure must still reject drainLiveEvents, even when stopLiveEvents is called afterwards.
      const realError = new Error('upstream live append rejected');
      const failingEntered = Promise.withResolvers<void>();
      const failingRelease = Promise.withResolvers<void>();
      const failingWriter = new WorkerTranscriptWriter({
        appendEvent: async () => {
          failingEntered.resolve();
          await failingRelease.promise;
          throw realError;
        },
        lineage,
        sessionDir: failingSessionDir,
      });
      const failingFirst = failingWriter.writeAndAppendEvent({ type: 'worker.ready' });
      const failingSecond = failingWriter.writeAndAppendEvent({
        data: { status: 'running' },
        type: 'worker.heartbeat',
      });
      await failingEntered.promise;
      failingWriter.stopLiveEvents(stopReason);
      failingRelease.resolve();
      await expect(failingFirst).rejects.toBe(realError);
      await expect(failingSecond).rejects.toBe(realError);
      await expect(failingWriter.drainLiveEvents()).rejects.toBe(realError);

      // Reusing the same Error instance for stopLiveEvents cannot hide an already-failed delivery.
      const reusedError = new Error('reused delivery failure');
      const reusedWriter = new WorkerTranscriptWriter({
        appendEvent: async () => {
          throw reusedError;
        },
        lineage,
        sessionDir: reusedSessionDir,
      });
      await expect(reusedWriter.writeAndAppendEvent({ type: 'worker.ready' })).rejects.toBe(
        reusedError
      );
      reusedWriter.stopLiveEvents(reusedError);
      await expect(reusedWriter.drainLiveEvents()).rejects.toBe(reusedError);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
      rmSync(failingSessionDir, { recursive: true, force: true });
      rmSync(reusedSessionDir, { recursive: true, force: true });
    }
  });

  it('drainLiveEvents preserves a later local append failure after an earlier event is suppressed', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-drain-mixed-eio-'));
    const eio = Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
    const stopReason = new Error('live output cancelled');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const appendEvent = vi.fn(async () => {
      entered.resolve();
      await release.promise;
    });
    const writer = new WorkerTranscriptWriter({ appendEvent, lineage, sessionDir });
    appendControl.failIf = (line) => (line.includes('"ordinal":3') ? eio : null);
    try {
      const first = writer.writeAndAppendEvent({
        data: { ordinal: 1, status: 'running' },
        type: 'worker.heartbeat',
      });
      const second = writer.writeAndAppendEvent({
        data: { ordinal: 2, status: 'running' },
        type: 'worker.heartbeat',
      });
      const third = writer.writeAndAppendEvent({
        data: { ordinal: 3, status: 'running' },
        type: 'worker.heartbeat',
      });
      await entered.promise;
      writer.stopLiveEvents(stopReason);
      release.resolve();

      await first;
      await expect(second).rejects.toBe(stopReason);
      await expect(third).rejects.toBe(eio);
      expect(appendEvent).toHaveBeenCalledTimes(1);
      expect(writer.liveEventsIncomplete).toBe(true);
      await expect(writer.drainLiveEvents()).rejects.toBe(eio);
    } finally {
      appendControl.failIf = null;
      release.resolve();
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('refuses runtime observations when live control is absent or after terminal sealing', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-obs-control-'));
    const observation: RuntimeObservation = {
      content: { state: 'off' },
      fact: {
        coverage: 'off',
        family: 'primary-content',
        kind: 'coverage',
        runtimeOriginRef: null,
      },
      observationId: 'obs_no_live',
      observedAt: '2026-10-21T00:00:00.000Z',
      sourceRef: 'source_no_live',
      sourceSequence: 0,
    };
    try {
      const withoutLive = new WorkerTranscriptWriter({ lineage, sessionDir });
      await expect(withoutLive.writeObservation(observation)).rejects.toThrow(
        'Runtime observations require unsealed live worker control.'
      );
      expect(existsSync(join(sessionDir, 'events.jsonl'))).toBe(false);

      const withLive = new WorkerTranscriptWriter({
        appendEvent: async () => undefined,
        lineage,
        sessionDir,
      });
      await withLive.writeTerminalOutcome({ status: 'completed', stopReason: 'completed' });
      await expect(withLive.writeObservation(observation)).rejects.toThrow(
        'Runtime observations require unsealed live worker control.'
      );
      expect(readJsonl(join(sessionDir, 'events.jsonl'))).toHaveLength(1);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('stops numbering new ordinary observations after an omission acknowledgement', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-observation-omission-'));
    try {
      const appendEvent = vi.fn(async () => undefined);
      const writer = new WorkerTranscriptWriter({ lineage, sessionDir, appendEvent });
      const observation: RuntimeObservation = {
        observationId: 'obs_omitted',
        sourceRef: 'source_test',
        sourceSequence: 0,
        observedAt: '2026-10-21T00:00:00.000Z',
        fact: { kind: 'origin', runtimeOriginRef: null, phase: 'completed' },
        content: { state: 'not-applicable' },
      };
      await writer.writeObservation(observation);
      writer.stopObservationDelivery();
      await writer.writeObservation({
        ...observation,
        observationId: 'obs_suppressed',
        sourceSequence: 1,
      });
      expect(appendEvent).toHaveBeenCalledTimes(1);
      await expect(
        writer.writeTerminalOutcome({ status: 'interrupted', stopReason: 'aborted' })
      ).resolves.toMatchObject({ sequence: 1 });
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('does not spool or send the body of omitted metadata', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-omitted-body-'));
    mkdirSync(dirname(join(sessionDir, workerObservationSourceRelativePath(0))), {
      recursive: true,
    });
    const appendEvent = vi.fn(async () => writer.stopObservationDelivery());
    const writer = new WorkerTranscriptWriter({ lineage, sessionDir, appendEvent });
    const bytes = Buffer.from('omitted body');
    try {
      await writer.writeObservation(
        {
          observationId: 'obs_omitted_body',
          sourceRef: 'source_test',
          sourceSequence: 0,
          observedAt: '2026-10-21T00:00:00.000Z',
          fact: { kind: 'tool', runtimeOriginRef: null, phase: 'completed', callRef: 'tool_call' },
          content: {
            state: 'expected',
            boundary: 'tool-args',
            mediaType: 'application/json',
            bytes: bytes.length,
            sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
            chunkCount: 1,
          },
        },
        bytes
      );
      await expect(
        writer.writeTerminalOutcome({ status: 'interrupted', stopReason: 'aborted' })
      ).resolves.toMatchObject({ sequence: 2 });
      expect(appendEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          event: expect.objectContaining({ type: 'observation.recorded' }),
        })
      );
      expect(existsSync(join(sessionDir, workerObservationSourceRelativePath(0)))).toBe(false);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('joins metadata admitted before cutoff while its local append is pending', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-metadata-stop-'));
    const appendEvent = vi.fn(async (_record: WorkerCanonicalEventRecord) => undefined);
    const writer = new WorkerTranscriptWriter({ lineage, sessionDir, appendEvent });
    appendControl.holdNext = true;
    appendControl.release = null;
    const observation = writer.writeObservation({
      observationId: 'obs_admitted',
      sourceRef: 'source_admitted',
      sourceSequence: 0,
      observedAt: '2026-10-21T00:00:00.000Z',
      fact: { kind: 'origin', runtimeOriginRef: null, phase: 'completed' },
      content: { state: 'not-applicable' },
    });
    try {
      await vi.waitFor(() => expect(appendControl.release).toBeTypeOf('function'));
      writer.stopObservationDelivery();
      expect(appendEvent).not.toHaveBeenCalled();
      releaseHeldAppend();
      await observation;
      expect(appendEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sequence: 0,
          event: expect.objectContaining({ type: 'observation.recorded' }),
        })
      );
      expect(readJsonl(join(sessionDir, 'events.jsonl'))).toEqual([appendEvent.mock.calls[0]![0]]);
    } finally {
      releaseHeldAppend();
      await Promise.allSettled([observation]);
      appendControl.holdNext = false;
      appendControl.release = null;
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('joins the entered capture chunk and preserves ordering when further delivery stops', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-capture-stop-'));
    mkdirSync(dirname(join(sessionDir, workerObservationSourceRelativePath(0))), {
      recursive: true,
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const accepted: WorkerCanonicalEventRecord[] = [];
    const writer = new WorkerTranscriptWriter({
      lineage,
      sessionDir,
      appendEvent: async (record) => {
        if (
          record.event.type === 'observation.content.chunk' &&
          record.event.data.chunkIndex === 0
        ) {
          entered.resolve();
          await release.promise;
        }
        accepted.push(record);
      },
    });
    const body = Buffer.alloc(RUNTIME_CONTENT_CHUNK_BYTES + 1, 97);
    const write = writer.writeObservation(
      {
        observationId: 'obs_partial',
        sourceRef: 'source_partial',
        sourceSequence: 0,
        observedAt: '2026-10-21T00:00:00.000Z',
        fact: {
          kind: 'assistant',
          messageRef: 'msg_partial',
          phase: 'completed',
          representation: 'snapshot',
          runtimeOriginRef: null,
        },
        content: {
          boundary: 'runtime.assistant.text',
          bytes: body.byteLength,
          chunkCount: 2,
          mediaType: 'text/plain',
          sha256: `sha256:${createHash('sha256').update(body).digest('hex')}`,
          state: 'expected',
        },
      },
      body
    );
    let ordinary: ReturnType<typeof writer.writeAndAppendEvent> | undefined;
    try {
      await Promise.race([
        entered.promise,
        write.then(() => {
          throw new Error('The first capture chunk did not enter delivery.');
        }),
      ]);
      writer.stopObservationDelivery();
      ordinary = writer.writeAndAppendEvent({ type: 'worker.ready' });
      expect(accepted.map((record) => record.sequence)).toEqual([0]);
      release.resolve();
      await write;
      await ordinary;
      expect(accepted.map((record) => [record.sequence, record.event.type])).toEqual([
        [0, 'observation.recorded'],
        [1, 'observation.content.chunk'],
        [3, 'worker.ready'],
      ]);
      expect(writer.liveEventsIncomplete).toBe(true);
    } finally {
      release.resolve();
      await Promise.allSettled([write, ordinary]);
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('refuses un-admitted or descriptor-mismatched observation bodies before advancing sequence or writing files', async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), 'openkit-transcript-obs-mismatch-'));
    const body = Buffer.from('admitted observation payload');
    const sha256: `sha256:${string}` = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    const appendEvent = vi.fn(async () => undefined);
    const writer = new WorkerTranscriptWriter({ appendEvent, lineage, sessionDir });
    const baseFact: RuntimeObservation['fact'] = {
      kind: 'assistant',
      messageRef: 'msg_1',
      phase: 'completed',
      representation: 'snapshot',
      runtimeOriginRef: null,
    };

    try {
      await expect(
        writer.writeObservation(
          {
            content: { state: 'off' },
            fact: baseFact,
            observationId: 'obs_unadmitted',
            observedAt: '2026-10-21T00:00:00.000Z',
            sourceRef: 'source_mismatch',
            sourceSequence: 0,
          },
          body
        )
      ).rejects.toThrow('Runtime observation body was not admitted.');

      const invalidContents: Array<RuntimeObservation['content']> = [
        {
          boundary: 'runtime.assistant.text',
          bytes: body.byteLength + 1,
          chunkCount: 1,
          mediaType: 'text/plain',
          sha256,
          state: 'expected',
        },
        {
          boundary: 'runtime.assistant.text',
          bytes: body.byteLength,
          chunkCount: 1,
          mediaType: 'text/plain',
          sha256: `sha256:${'0'.repeat(64)}`,
          state: 'expected',
        },
        {
          boundary: 'runtime.assistant.text',
          bytes: body.byteLength,
          chunkCount: 2,
          mediaType: 'text/plain',
          sha256,
          state: 'expected',
        },
      ];
      for (const invalidContent of invalidContents) {
        await expect(
          writer.writeObservation(
            {
              content: invalidContent,
              fact: baseFact,
              observationId: 'obs_mismatch',
              observedAt: '2026-10-21T00:00:00.000Z',
              sourceRef: 'source_mismatch',
              sourceSequence: 0,
            },
            body
          )
        ).rejects.toThrow('Runtime observation body does not match its descriptor.');
      }

      expect(appendEvent).not.toHaveBeenCalled();
      expect(existsSync(join(sessionDir, 'events.jsonl'))).toBe(false);

      const validRecord = await writer.writeAndAppendEvent({ type: 'worker.ready' });
      expect(validRecord.sequence).toBe(0);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });
});

function readJsonl(path: string): unknown[] {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
}
