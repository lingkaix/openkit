import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkerObservationDataSchema } from '@openkit/worker-protocol';
import { describe, expect, it, vi } from 'vitest';
import { CodexRuntimeCapture } from './codex-runtime-capture.js';
import {
  NativeRuntimeCapture,
  type RuntimeCaptureInput,
  type RuntimeObservation,
  runtimeOriginRef,
  runtimeRef,
} from './runtime-capture.js';

// RET Capture Safety: one native semantic unit has the same secret refusal across filesystem read boundaries.
it('RET E r2 REVIEW R1 refuses a split credential in a real rollout just as in one complete unit', async () => {
  const f = await fixture('on');
  const input = {
    ...f.input,
    nativeLogMaxBytes: 16 * 1024 * 1024,
    authoredVersion: '0.153.4',
    credentialValues: ['ret-e-synthetic-credential'],
  };
  const capture = await CodexRuntimeCapture.create(input, f.home, '0.153.4');
  const bytes = Buffer.from(
    lines(meta('root'), {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        channel: 'analysis',
        content: [
          { type: 'output_text', text: 'ret-e-', padding: 'x'.repeat(256 * 1024) },
          { type: 'output_text', text: 'synthetic-credential' },
        ],
      },
    })
  );
  const whole: Array<{ record: RuntimeObservation; body?: Uint8Array }> = [];
  const wholeCapture = new NativeRuntimeCapture({
    ...input,
    emit: async (record, body) => {
      whole.push({
        record: WorkerObservationDataSchema.parse(record),
        ...(body ? { body: Buffer.from(body) } : {}),
      });
    },
  });
  try {
    // Identical bytes in one write establish that the credential and native shape are admitted to the check.
    await wholeCapture.write('whole-rollout', bytes, {
      harness: 'codex',
      format: 'codex-session-jsonl',
      runtimeOriginRef: null,
    });
    await wholeCapture.finish();
    expect(whole.flatMap(({ body }) => (body ? [body] : []))).toEqual([]);
    expect(
      whole.some(
        ({ record }) =>
          record.content.state === 'unavailable' && record.content.reason === 'credential-excluded'
      )
    ).toBe(true);

    // The real producer reads this larger file in 64 KiB pieces; no collector or read seam is mocked.
    await writeFile(f.path('root'), bytes);
    await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
    await capture.finalize();
    const retained = Buffer.concat(
      f.received.flatMap(({ record, body }) =>
        record.fact.kind === 'native-transcript' && body ? [body] : []
      )
    );
    // Inspect retained bytes before parsing; neither part of the refused native unit may escape.
    expect.soft(retained.includes(Buffer.from('"text":"ret-e-"'))).toBe(false);
    expect.soft(retained.includes(Buffer.from('"text":"synthetic-credential"'))).toBe(false);
    expect
      .soft(
        f.received.some(
          ({ record }) =>
            record.sourceRef === `${runtimeRef('rts', input.packageSnapshotId, 'root')}:native` &&
            record.content.state === 'unavailable' &&
            record.content.reason === 'credential-excluded'
        )
      )
      .toBe(true);
  } finally {
    await capture.invalidate().catch(() => undefined);
    await rm(f.home, { recursive: true, force: true });
  }
});

// RET Native Transcripts And Runtime Logs: supervision loss keeps observed prefixes with a named gap.
it('RET E REVIEW R3 retains a read Codex rollout prefix when supervision invalidates capture', async () => {
  const f = await fixture('on');
  const capture = await CodexRuntimeCapture.create(
    { ...f.input, nativeLogMaxBytes: 16 * 1024 * 1024, authoredVersion: '0.153.4' },
    f.home,
    '0.153.4'
  );
  const prefix = Buffer.from(
    lines(meta('root'), {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        channel: 'analysis',
        content: [{ type: 'output_text', text: 'crash-prefix' }],
      },
    })
  );
  const sourceRef = runtimeRef('rts', f.input.packageSnapshotId, 'root');
  try {
    await writeFile(f.path('root'), prefix);
    // Await the existing stdout path's rollout poll before invalidating supervision.
    await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
    await capture.invalidate();
    const native = f.received.filter(
      ({ record, body }) => record.fact.kind === 'native-transcript' && body
    );
    expect.soft(Buffer.concat(native.map(({ body }) => body!))).toEqual(prefix);
    expect.soft(native.every(({ record }) => record.fact.native?.sourceEnded === false)).toBe(true);
    expect
      .soft(
        f.received.some(
          ({ record }) =>
            (record.sourceRef === sourceRef || record.sourceRef === `${sourceRef}:native`) &&
            record.fact.coverage === 'unavailable' &&
            record.fact.reason === 'collector-failed'
        )
      )
      .toBe(true);
  } finally {
    await capture.invalidate().catch(() => undefined);
    await rm(f.home, { recursive: true, force: true });
  }
});

/** Encodes complete native frames without transforming admitted content strings. */
function lines(...records: unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}
/** Constructs the pinned first rollout metadata line for a reachable native thread. */
function meta(id: string, parent?: string, version = '0.153.4') {
  return {
    type: 'session_meta',
    payload: {
      id,
      session_id: 'root',
      cli_version: version,
      ...(parent
        ? {
            parent_thread_id: parent,
            source: {
              subagent: {
                thread_spawn: { parent_thread_id: parent, depth: parent === 'root' ? 1 : 2 },
              },
            },
          }
        : {}),
    },
  };
}
/** Installs one isolated source and a schema-validating observation receiver. */
async function fixture(value: 'off' | 'on') {
  const home = await mkdtemp(join(tmpdir(), 'codex-live-'));
  await mkdir(join(home, 'sessions'));
  const received: Array<{ record: RuntimeObservation; body?: Uint8Array }> = [];
  const input: RuntimeCaptureInput = {
    packageSnapshotId: 'aep_live',
    captureCoverage: { scope: 'task', value },
    credentialValues: ['secret-canary'],
    emit: async (record, body) => {
      received.push({
        record: WorkerObservationDataSchema.parse(record),
        ...(body ? { body: Buffer.from(body) } : {}),
      });
    },
  };
  return {
    home,
    input,
    received,
    path: (id: string) => join(home, 'sessions', `rollout-${id}.jsonl`),
  };
}

describe('incremental Codex capture', () => {
  it('retains a complete native ancestry fault as a gap without failing collection finalization', async () => {
    const f = await fixture('on');
    const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
    try {
      await writeFile(f.path('root'), lines(meta('root')));
      await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
      await capture.writeStdout(
        Buffer.from(
          lines({
            type: 'item.completed',
            item: {
              type: 'collab_tool_call',
              id: 'self-spawn',
              tool: 'spawn_agent',
              sender_thread_id: 'root',
              receiver_thread_ids: ['root'],
              status: 'completed',
            },
          })
        )
      );
      expect(
        f.received.some(
          ({ record }) =>
            record.fact.kind === 'coverage' &&
            record.fact.coverage === 'unavailable' &&
            record.fact.reason !== undefined
        )
      ).toBe(true);
      await capture.finalize();
      expect(f.received.some(({ record }) => record.fact.coverage === 'ended')).toBe(true);
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it('retains a gap when a reachable child rollout disappears after discovery', async () => {
    const f = await fixture('on');
    const childRef = runtimeOriginRef('aep_live', 'child');
    const childPath = f.path('child');
    let removedAfterOrigin = false;
    const capture = await CodexRuntimeCapture.create(
      {
        ...f.input,
        emit: async (record, body) => {
          await f.input.emit(record, body);
          if (
            !removedAfterOrigin &&
            record.fact.kind === 'origin' &&
            record.sourceRef === runtimeRef('rts', 'aep_live', 'child') &&
            record.fact.runtimeOriginRef === childRef
          ) {
            await rm(childPath);
            removedAfterOrigin = true;
          }
        },
      },
      f.home,
      '0.153.4'
    );
    try {
      await writeFile(f.path('root'), lines(meta('root')));
      await writeFile(
        childPath,
        lines(meta('child', 'root'), {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            channel: 'final',
            content: [{ type: 'output_text', text: 'vanishing child content' }],
          },
        })
      );
      await capture.writeStdout(
        Buffer.from(
          lines(
            { type: 'thread.started', thread_id: 'root' },
            {
              type: 'item.completed',
              item: {
                type: 'collab_tool_call',
                id: 'spawn-child',
                tool: 'spawn_agent',
                sender_thread_id: 'root',
                receiver_thread_ids: ['child'],
                status: 'completed',
              },
            }
          )
        )
      );
      expect(removedAfterOrigin).toBe(true);
      expect(
        f.received.some(
          ({ record }) =>
            record.fact.kind === 'coverage' &&
            record.fact.family === 'child-content' &&
            record.fact.coverage === 'unavailable' &&
            record.fact.reason !== undefined
        )
      ).toBe(true);
      await capture.finalize();
      expect(f.received.some(({ body }) => body)).toBe(false);
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it('does not tail a descendant through duplicated child ancestry', async () => {
    const f = await fixture('on');
    const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
    try {
      await writeFile(f.path('root'), lines(meta('root')));
      await writeFile(f.path('child'), lines(meta('child', 'root')));
      await writeFile(f.path('child-copy'), lines(meta('child', 'root')));
      await writeFile(
        f.path('grandchild'),
        lines(meta('grandchild', 'child'), {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            channel: 'final',
            content: [{ type: 'output_text', text: 'untrusted descendant body' }],
          },
        })
      );
      await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
      await capture.finalize();
      expect(
        f.received.some(
          ({ record }) =>
            record.fact.kind === 'coverage' &&
            record.fact.family === 'child-metadata' &&
            record.fact.coverage === 'unavailable' &&
            record.fact.reason === 'source-changed'
        )
      ).toBe(true);
      expect(
        f.received.filter(
          ({ record }) =>
            record.sourceRef === runtimeRef('rts', 'aep_live', 'grandchild') &&
            record.fact.kind !== 'coverage'
        )
      ).toEqual([]);
      const receivedText = [
        JSON.stringify(f.received.map(({ record }) => record)),
        ...f.received.map(({ body }) => (body ? Buffer.from(body).toString('utf8') : '')),
      ].join('\n');
      expect(receivedText).not.toContain('untrusted descendant body');
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it('fails the next stdout write after a timer-only required observation append fails', async () => {
    const f = await fixture('on');
    const childSourceRef = runtimeRef('rts', 'aep_live', 'child');
    let rejected = false;
    const capture = await CodexRuntimeCapture.create(
      {
        ...f.input,
        emit: async (record, body) => {
          if (!rejected && record.sourceRef === childSourceRef && record.fact.kind === 'origin') {
            rejected = true;
            throw new Error('injected timer observation append rejection');
          }
          await f.input.emit(record, body);
        },
      },
      f.home,
      '0.153.4'
    );
    try {
      await writeFile(f.path('root'), lines(meta('root')));
      await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
      await writeFile(f.path('child'), lines(meta('child', 'root')));
      await vi.waitFor(() => expect(rejected).toBe(true));
      await new Promise<void>((resolve) => setImmediate(resolve));
      await expect(
        capture.writeStdout(
          Buffer.from(
            lines({
              type: 'item.completed',
              item: { id: 'continued', type: 'agent_message', text: 'continued' },
            })
          )
        )
      ).rejects.toThrow('injected timer observation append rejection');
      expect(f.received.some(({ record }) => record.fact.reason === 'collector-failed')).toBe(
        false
      );
      await expect(capture.finalize()).rejects.toThrow(
        'injected timer observation append rejection'
      );
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it.each(['on', 'off'] as const)(
    'retains nested child activity before quiet parent completion with capture %s',
    async (value) => {
      const f = await fixture(value);
      const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
      const text = '  child outward 💡\n\n';
      const args = ' {"command":"read file"}  ';
      const result = '  exact result\n';
      try {
        await writeFile(f.path('root'), lines(meta('root')));
        await capture.writeStdout(
          Buffer.from(
            lines(
              { type: 'thread.started', thread_id: 'root' },
              {
                type: 'item.completed',
                item: {
                  type: 'collab_tool_call',
                  id: 'spawn-1',
                  tool: 'spawn_agent',
                  sender_thread_id: 'root',
                  receiver_thread_ids: ['child'],
                  status: 'completed',
                  agents_states: { child: { status: 'running', message: null } },
                },
              }
            )
          )
        );
        // No subsequent parent stdout: periodic tailing must discover the child and grandchild.
        await writeFile(
          f.path('child'),
          lines(
            meta('child', 'root'),
            {
              type: 'response_item',
              payload: { type: 'function_call', call_id: 'call-1', name: 'shell', arguments: args },
            },
            {
              type: 'response_item',
              payload: { type: 'function_call_output', call_id: 'call-1', output: result },
            },
            {
              type: 'response_item',
              payload: { type: 'reasoning', summary: [{ text: 'hidden-reasoning-canary' }] },
            },
            {
              type: 'response_item',
              payload: {
                type: 'message',
                role: 'assistant',
                channel: 'analysis',
                content: [{ type: 'output_text', text: 'hidden-analysis-canary' }],
              },
            },
            {
              type: 'response_item',
              payload: {
                type: 'message',
                role: 'assistant',
                channel: 'final',
                content: [{ type: 'output_text', text }],
              },
            }
          )
        );
        await writeFile(
          f.path('grandchild'),
          lines(meta('grandchild', 'child'), {
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'grandchild answer' }],
            },
          })
        );
        await vi.waitFor(() =>
          expect(
            f.received.some(
              ({ record }) =>
                record.fact.runtimeOriginRef === runtimeOriginRef('aep_live', 'grandchild') &&
                record.fact.kind === 'assistant'
            )
          ).toBe(true)
        );
        const childRef = runtimeOriginRef('aep_live', 'child');
        expect(
          f.received
            .filter(
              ({ record }) =>
                record.fact.kind === 'origin' && record.fact.runtimeOriginRef === childRef
            )
            .map(({ record }) => record.fact.phase)
        ).not.toContain('completed');
        expect(
          f.received.some(
            ({ record }) =>
              record.fact.parentRuntimeOriginRef === childRef &&
              record.fact.runtimeOriginRef === runtimeOriginRef('aep_live', 'grandchild')
          )
        ).toBe(true);
        const tools = f.received.filter(
          ({ record, body }) =>
            record.fact.kind === 'tool' &&
            record.fact.runtimeOriginRef === childRef &&
            (value === 'off' || body !== undefined)
        );
        expect(tools.map(({ record }) => record.fact.phase)).toEqual(['started', 'completed']);
        expect(tools[0]?.record.fact.callRef).toBe(tools[1]?.record.fact.callRef);
        if (value === 'on') {
          expect(tools.map(({ body }) => Buffer.from(body!).toString())).toEqual([args, result]);
          expect(f.received.some(({ body }) => body && Buffer.from(body).toString() === text)).toBe(
            true
          );
        } else {
          expect(f.received.every(({ body }) => body === undefined)).toBe(true);
          expect(tools.every(({ record }) => record.content.state === 'off')).toBe(true);
        }
        const receivedText = [
          JSON.stringify(f.received.map(({ record }) => record)),
          ...f.received.map(({ body }) => (body ? Buffer.from(body).toString('utf8') : '')),
        ].join('\n');
        expect(receivedText).not.toContain('hidden-');
        await capture.finalize();
        expect(f.received.some(({ record }) => record.fact.coverage === 'ended')).toBe(true);
        const finalReceivedText = [
          JSON.stringify(f.received.map(({ record }) => record)),
          ...f.received.map(({ body }) => (body ? Buffer.from(body).toString('utf8') : '')),
        ].join('\n');
        expect(finalReceivedText).not.toContain('hidden-');
      } finally {
        await capture.invalidate();
        await rm(f.home, { recursive: true, force: true });
      }
    }
  );

  it('excludes pre-launch retained bodies and never turns wait receivers into children', async () => {
    const f = await fixture('on');
    await writeFile(
      f.path('root'),
      lines(meta('root'), {
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'prior-turn-canary' },
      })
    );
    await writeFile(
      f.path('foreign'),
      lines(meta('foreign'), {
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'foreign-canary' },
      })
    );
    const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
    try {
      await appendFile(
        f.path('root'),
        lines({ type: 'event_msg', payload: { type: 'agent_message', message: 'current turn' } })
      );
      await capture.writeStdout(
        Buffer.from(
          lines(
            { type: 'thread.started', thread_id: 'root' },
            {
              type: 'item.completed',
              item: {
                id: 'wait-1',
                type: 'collab_tool_call',
                tool: 'wait',
                sender_thread_id: 'root',
                receiver_thread_ids: ['foreign'],
                status: 'completed',
              },
            }
          )
        )
      );
      await capture.finalize();
      const bodies = f.received
        .map(({ body }) => (body ? Buffer.from(body).toString() : ''))
        .join('|');
      expect(bodies).toContain('current turn');
      expect(bodies).not.toContain('canary');
      expect(
        f.received.some(({ record }) => record.fact.parentRuntimeOriginRef !== undefined)
      ).toBe(false);
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it('preserves empty/Unicode bodies, rejects credentials and reports partial or missing sources', async () => {
    const f = await fixture('on');
    const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
    try {
      await writeFile(f.path('root'), lines(meta('root')));
      const bytes = Buffer.from(
        lines(
          { type: 'thread.started', thread_id: 'root' },
          { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: ' 💡\n ' } },
          { type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: '' } },
          {
            type: 'item.completed',
            item: { id: 'm3', type: 'agent_message', text: 'secret-canary' },
          },
          {
            type: 'item.completed',
            item: {
              id: 's1',
              type: 'collab_tool_call',
              tool: 'spawn_agent',
              sender_thread_id: 'root',
              receiver_thread_ids: ['missing'],
              status: 'completed',
            },
          }
        )
      );
      const split = bytes.indexOf(Buffer.from('💡')) + 2;
      await capture.writeStdout(bytes.subarray(0, split));
      await capture.writeStdout(bytes.subarray(split));
      await capture.writeStdout(Buffer.from('{"unfinished":'));
      await capture.finalize();
      expect(f.received.some(({ body }) => body && Buffer.from(body).toString() === ' 💡\n ')).toBe(
        true
      );
      expect(
        f.received.some(
          ({ record }) =>
            record.content.state === 'expected' &&
            record.content.bytes === 0 &&
            record.content.chunkCount === 0
        )
      ).toBe(true);
      expect(
        f.received.some(
          ({ record }) =>
            record.content.state === 'unavailable' &&
            record.content.reason === 'credential-excluded'
        )
      ).toBe(true);
      expect(f.received.some(({ record }) => record.fact.reason === 'partial-frame')).toBe(true);
      expect(f.received.some(({ record }) => record.fact.reason === 'source-missing')).toBe(true);
      expect(
        f.received.every(
          ({ body }) => !body || !Buffer.from(body).toString().includes('secret-canary')
        )
      ).toBe(true);
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it('does not re-admit copied ancestor history before the child-owned settings boundary', async () => {
    const f = await fixture('on');
    const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
    try {
      const childMeta = meta('child', 'root');
      await writeFile(f.path('root'), lines(meta('root')));
      await writeFile(
        f.path('child'),
        lines(
          { ...childMeta, payload: { ...childMeta.payload, forked_from_id: 'root' } },
          {
            type: 'event_msg',
            payload: { type: 'agent_message', message: 'copied-prior-turn-canary' },
          },
          meta('root'),
          { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: 'root' } },
          {
            type: 'event_msg',
            payload: { type: 'agent_message', message: 'copied-parent-canary' },
          },
          { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: 'child' } },
          { type: 'event_msg', payload: { type: 'agent_message', message: 'new child content' } }
        )
      );
      await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
      await capture.finalize();
      expect(
        f.received.map(({ body }) => body && Buffer.from(body).toString()).filter(Boolean)
      ).toEqual(['new child content']);
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it('reports a removed reachable source after admitting its earlier complete content', async () => {
    const f = await fixture('on');
    const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
    try {
      await writeFile(f.path('root'), lines(meta('root')));
      await writeFile(
        f.path('child'),
        lines(meta('child', 'root'), {
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'before removal' },
        })
      );
      await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
      expect(
        f.received.some(({ body }) => body && Buffer.from(body).toString() === 'before removal')
      ).toBe(true);
      await rm(f.path('child'));
      await capture.finalize();
      expect(f.received.some(({ record }) => record.fact.reason === 'source-missing')).toBe(true);
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it('records a reachable version mismatch without admitting its body', async () => {
    const f = await fixture('on');
    const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
    try {
      await writeFile(f.path('root'), lines(meta('root')));
      await writeFile(
        f.path('child'),
        lines(meta('child', 'root', 'unsupported'), {
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'wrong-version-canary' },
        })
      );
      await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
      await capture.finalize();
      expect(f.received.some(({ record }) => record.fact.reason === 'version-mismatch')).toBe(true);
      expect(
        f.received.every(
          ({ body }) => !body || !Buffer.from(body).toString().includes('wrong-version-canary')
        )
      ).toBe(true);
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });
});

it('restores resumed child parser eligibility at the pre-launch watermark without retaining history', async () => {
  const f = await fixture('on');
  const childMeta = meta('child', 'root');
  await writeFile(f.path('root'), lines(meta('root')));
  await writeFile(
    f.path('child'),
    lines(
      { ...childMeta, payload: { ...childMeta.payload, forked_from_id: 'root' } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: 'child' } },
      { type: 'event_msg', payload: { type: 'agent_message', message: 'historical body' } }
    )
  );
  const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
  try {
    await appendFile(
      f.path('child'),
      lines({ type: 'event_msg', payload: { type: 'agent_message', message: 'fresh body' } })
    );
    await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
    await capture.finalize();
    expect(
      f.received.filter(({ body }) => body).map(({ body }) => Buffer.from(body!).toString())
    ).toEqual(['fresh body']);
    expect(f.received.some(({ record }) => record.fact.reason === 'source-missing')).toBe(false);
  } finally {
    await capture.invalidate();
    await rm(f.home, { recursive: true, force: true });
  }
});

it('does not report a watermarked child as current-Turn activity without new source bytes', async () => {
  const f = await fixture('on');
  await writeFile(f.path('root'), lines(meta('root')));
  await writeFile(
    f.path('child'),
    lines(meta('child', 'root'), {
      type: 'event_msg',
      payload: { type: 'agent_message', message: 'earlier Turn only' },
    })
  );
  const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
  try {
    await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
    await capture.finalize();
    const childRef = runtimeOriginRef('aep_live', 'child');
    expect(f.received.filter(({ record }) => record.fact.runtimeOriginRef === childRef)).toEqual(
      []
    );
    expect(
      f.received.every(
        ({ body }) => !body || !Buffer.from(body).toString().includes('earlier Turn only')
      )
    ).toBe(true);
  } finally {
    await capture.invalidate();
    await rm(f.home, { recursive: true, force: true });
  }
});

it('treats all anonymous outward message fields as one credential-admission unit', async () => {
  const f = await fixture('on');
  const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
  try {
    await writeFile(f.path('root'), lines(meta('root')));
    await writeFile(
      f.path('child'),
      lines(meta('child', 'root'), {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: 'secret-' },
            { type: 'output_text', text: 'canary' },
          ],
        },
      })
    );
    await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
    await capture.finalize();
    expect(f.received.some(({ body }) => body)).toBe(false);
    expect(
      f.received.some(
        ({ record }) =>
          record.content.state === 'unavailable' && record.content.reason === 'credential-excluded'
      )
    ).toBe(true);
  } finally {
    await capture.invalidate();
    await rm(f.home, { recursive: true, force: true });
  }
});

it('trusts an App Server rollout only when create is given that cli_version', async () => {
  const f = await fixture('on');
  const mismatched = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
  try {
    await writeFile(f.path('root'), lines(meta('root', undefined, '0.166.0')));
    await mismatched.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
    await mismatched.finalize();
    expect(
      f.received.some(
        ({ record }) => record.fact.kind === 'coverage' && record.fact.reason === 'version-mismatch'
      )
    ).toBe(true);
  } finally {
    await mismatched.invalidate();
  }
  f.received.length = 0;
  const matched = await CodexRuntimeCapture.create(f.input, f.home, '0.166.0');
  try {
    await matched.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
    await matched.finalize();
    expect(
      f.received.some(
        ({ record }) => record.fact.kind === 'coverage' && record.fact.reason === 'version-mismatch'
      )
    ).toBe(false);
  } finally {
    await matched.invalidate();
    await rm(f.home, { recursive: true, force: true });
  }
});

// RET Native Transcripts And Runtime Logs: retain original associated sources before parsing.
describe('RET E2 native rollout bytes', () => {
  it('keeps the exact new primary and child prefixes, excluding pre-launch history and RPC stdout', async () => {
    const f = await fixture('on');
    const old = Buffer.from(lines(meta('root'), { type: 'future', old: 'PRELAUNCH' }));
    await writeFile(f.path('root'), old);
    const input = { ...f.input, nativeLogMaxBytes: 7, authoredVersion: '0.153.4' };
    const capture = await CodexRuntimeCapture.create(input, f.home, '0.153.4');
    const primary = Buffer.from(
      ' {"type":"future","opaque":{"n":9007199254740993,"text":"α"}}\r\n'
    );
    const child = Buffer.concat([
      Buffer.from(lines(meta('child', 'root'))),
      Buffer.from('{"type":"future","child":"prefix'),
      Buffer.from([0xe2, 0x82]),
    ]);
    try {
      await appendFile(f.path('root'), primary);
      await writeFile(f.path('child'), child);
      await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
      await capture.finalize();
      const retained = (id: string) =>
        f.received.filter(
          ({ record, body }) =>
            record.fact.kind === 'native-transcript' &&
            record.fact.runtimeOriginRef === runtimeOriginRef('aep_live', id) &&
            body
        );
      expect(Buffer.concat(retained('root').map(({ body }) => Buffer.from(body!)))).toEqual(
        primary
      );
      expect(Buffer.concat(retained('child').map(({ body }) => Buffer.from(body!)))).toEqual(child);
      expect(retained('root')[0]?.record.fact.native).toMatchObject({
        harness: 'codex',
        authoredVersion: '0.153.4',
        measuredVersion: null,
        preLaunchWatermark: old.length,
        range: { start: old.length, end: old.length + primary.length },
      });
      expect(retained('child')[0]?.record.fact.native?.preLaunchWatermark).toBe(0);
      expect(f.received.some(({ record }) => record.fact.reason === 'partial-frame')).toBe(true);
      expect(
        f.received.filter(({ record, body }) => record.fact.kind === 'runtime-log' && body)
      ).toEqual([]);
      expect(
        Buffer.concat(f.received.flatMap(({ body }) => (body ? [Buffer.from(body)] : []))).includes(
          Buffer.from('PRELAUNCH')
        )
      ).toBe(false);
      expect(
        retained('root').every(
          ({ record }) =>
            record.content.state === 'expected' && record.content.boundary === 'native-content-v1'
        )
      ).toBe(true);
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it('keeps an admitted prefix while refusing replacement bytes from a changed source', async () => {
    const f = await fixture('on');
    const prefix = Buffer.from(
      lines(meta('root'), { type: 'future', retained: 'before replacement' })
    );
    const capture = await CodexRuntimeCapture.create(
      { ...f.input, nativeLogMaxBytes: 7, authoredVersion: '0.153.4' },
      f.home,
      '0.153.4'
    );
    try {
      await writeFile(f.path('root'), prefix);
      await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
      // Keep the old inode allocated so the replacement cannot accidentally reuse it.
      const original = await import('node:fs/promises').then((fs) => fs.open(f.path('root'), 'r'));
      try {
        await rm(f.path('root'));
        await writeFile(
          f.path('root'),
          lines(meta('root'), { type: 'future', forbidden: 'REPLACEMENT' })
        );
        await capture.finalize();
      } finally {
        await original.close();
      }
      const bytes = Buffer.concat(
        f.received.flatMap(({ record, body }) =>
          record.fact.kind === 'native-transcript' && body ? [Buffer.from(body)] : []
        )
      );
      expect(bytes).toEqual(prefix);
      expect(bytes.includes(Buffer.from('REPLACEMENT'))).toBe(false);
      expect(f.received.some(({ record }) => record.fact.reason === 'source-changed')).toBe(true);
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it('retains a raw frame beyond the structural parser ceiling as bounded native publications', async () => {
    const f = await fixture('on');
    const capture = await CodexRuntimeCapture.create(
      { ...f.input, nativeLogMaxBytes: 3, authoredVersion: '0.153.4' },
      f.home,
      '0.153.4'
    );
    const bytes = Buffer.from(
      `${lines(meta('root'))}{"type":"future","raw":"${'x'.repeat(16 * 1024 * 1024)}"}\n`
    );
    try {
      await writeFile(f.path('root'), bytes);
      await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
      await capture.finalize();
      const bodies = f.received.filter(
        ({ record, body }) => record.fact.kind === 'native-transcript' && body
      );
      const retained = Buffer.concat(bodies.map(({ body }) => Buffer.from(body!)));
      expect(retained.length).toBe(bytes.length);
      expect(retained.equals(bytes)).toBe(true);
      expect(bodies.every(({ body }) => body!.byteLength <= 16 * 1024 * 1024)).toBe(true);
      expect(f.received.some(({ record }) => record.fact.reason === 'limit-exceeded')).toBe(true);
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it('reports limit-exceeded when rollout candidate discovery exceeds the 256-file hard cap', async () => {
    const f = await fixture('on');
    await writeFile(f.path('000-root'), lines(meta('root')));
    for (let index = 0; index < 256; index += 1) {
      await writeFile(
        f.path(`100-unrelated-${String(index).padStart(3, '0')}`),
        lines(meta(`unrelated-${index}`))
      );
    }
    const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
    try {
      await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
      await capture.finalize();
      expect(
        f.received.some(
          ({ record }) =>
            record.fact.kind === 'coverage' &&
            record.fact.family === 'child-metadata' &&
            record.fact.coverage === 'unavailable' &&
            record.fact.reason === 'limit-exceeded'
        )
      ).toBe(true);
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it('refuses a primary rollout candidate that declares a native parent', async () => {
    const f = await fixture('on');
    const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
    try {
      await writeFile(
        f.path('root'),
        lines(meta('root', 'foreign-parent'), {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            channel: 'final',
            content: [{ type: 'output_text', text: 'spoofed-primary-body' }],
          },
        })
      );
      await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
      await capture.finalize();
      expect(
        f.received.some(
          ({ record }) =>
            record.sourceRef === runtimeRef('rts', 'aep_live', 'root') &&
            record.fact.kind === 'coverage' &&
            record.fact.family === 'child-metadata' &&
            record.fact.coverage === 'unavailable' &&
            record.fact.reason === 'source-changed'
        )
      ).toBe(true);
      const bodies = f.received
        .map(({ body }) => (body ? Buffer.from(body).toString('utf8') : ''))
        .join('\n');
      expect(bodies).not.toContain('spoofed-primary-body');
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });

  it('reports malformed-frame on conflicting primary thread.started identities', async () => {
    const f = await fixture('on');
    const capture = await CodexRuntimeCapture.create(f.input, f.home, '0.153.4');
    try {
      await writeFile(f.path('root-a'), lines(meta('root-a')));
      await writeFile(f.path('root-b'), lines(meta('root-b')));
      await capture.writeStdout(
        Buffer.from(
          lines(
            { type: 'thread.started', thread_id: 'root-a' },
            { type: 'thread.started', thread_id: 'root-b' }
          )
        )
      );
      await capture.finalize();
      expect(
        f.received.some(
          ({ record }) =>
            record.fact.kind === 'coverage' &&
            record.fact.family === 'primary-content' &&
            record.fact.coverage === 'unavailable' &&
            record.fact.reason === 'malformed-frame'
        )
      ).toBe(true);
    } finally {
      await capture.invalidate();
      await rm(f.home, { recursive: true, force: true });
    }
  });
});

// RET Capture Coverage: required native publication failure stays fail-closed and does not retry native work.
it('RET E2 propagates native publication refusal and keeps it failed on drain retry', async () => {
  const f = await fixture('on');
  const refused = new Error('E2 native publication refused');
  const input = {
    ...f.input,
    nativeLogMaxBytes: 7,
    authoredVersion: '0.153.4',
    emit: async (record: RuntimeObservation, body?: Uint8Array) => {
      if (record.fact.kind === 'native-transcript' && body) throw refused;
      await f.input.emit(record, body);
    },
  };
  const capture = await CodexRuntimeCapture.create(input, f.home, '0.153.4');
  let failure: unknown;
  try {
    await writeFile(
      f.path('root'),
      lines(meta('root'), { type: 'future', raw: 'safe native bytes' })
    );
    try {
      await capture.writeStdout(Buffer.from(lines({ type: 'thread.started', thread_id: 'root' })));
      await capture.finalize();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBe(refused);
    await expect(capture.finalize()).rejects.toBe(refused);
    expect(
      f.received.filter(({ record, body }) => record.fact.kind === 'native-transcript' && body)
    ).toEqual([]);
  } finally {
    await capture.invalidate().catch(() => undefined);
    await rm(f.home, { recursive: true, force: true });
  }
});
