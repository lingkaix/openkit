// openkit-test-platform: posix

import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, getEventListeners, once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { ReasoningEffort } from '@openkit/protocol';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkerAdapterLlmRoute,
  WorkerAdapterResult,
  WorkerResidentOpenInput,
  WorkerResidentSession,
  WorkerResidentTurn,
  WorkerResidentTurnInput,
} from '../adapter-registry.js';
import { WORKER_ADAPTERS } from '../adapter-registry.js';
import { WorkerControlError, type WorkerControlFetch } from '../control-client.js';
import { WorkerHarness } from '../harness.js';
import type { SandboxIntegrationClient } from '../integration-client.js';
import { LIFECYCLE_DEFAULTS, LifecycleDeadline } from '../lifecycle-deadline.js';
import { nativeStartupAdmission } from '../native-startup.js';
import {
  RuntimeCaptureStoppedError,
  type RuntimeObservation,
  RuntimeSemanticCapture,
} from '../runtime-capture.js';
import {
  type SyntheticCapability,
  startSyntheticCapability,
} from '../test-support/synthetic-capability.js';
import {
  type CapturedInference,
  requestTexts,
  type SyntheticInference,
  startSyntheticInference,
} from '../test-support/synthetic-inference.js';
import { WorkerTranscriptWriter } from '../transcript.js';
import { runResidentTurn } from '../turn.js';
import { TurnTimeline } from '../turn-timeline.js';
import {
  boundOpenCodeDiagnostic,
  createOpenCodeAdapter,
  OPENCODE_LISTS_TOOLS_AT_TURN_START,
  OPENCODE_PERMISSION_REPLY,
  OPENCODE_PROVIDER_ID,
  opencodeAdapter,
  resolveOpenCodeBinary,
  surfaceUnprovedOpenCodeTurn,
} from './opencode.js';
import { OPENCODE_PLUGIN_SOURCE } from './opencode-plugin.js';

const RESULT_LIMIT = 16 * 1024 * 1024;
const nativeDatabaseNames = [
  { kind: 'default', filename: undefined },
  { kind: 'configured', filename: 'retained-fixture.db' },
];
const sessions: WorkerResidentSession[] = [];
const servers: Array<{ close(): Promise<void> }> = [];
const roots: string[] = [];

beforeEach(() => {
  // Image-default qualification owns its own fixtures; ordinary adapter cases use an empty image.
  const image = mkdtempSync(join(tmpdir(), 'openkit-opencode-image-'));
  roots.push(image);
  vi.stubEnv('HOME', image);
});

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close().catch(() => undefined)));
  await Promise.all(servers.splice(0).map((server) => server.close().catch(() => undefined)));
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
  vi.unstubAllEnvs();
});

describe('OpenCode resident adapter', () => {
  /** Uses the existing SDK-shaped double and child peer to observe retained conversation collection. */
  function timelineFixture(second: 'new' | 'empty' | 'failed' | 'completed', parts: object[] = []) {
    const layout = makeRoots();
    const creds = loopback('timeline-history', 'http://127.0.0.1:9');
    const child = stubbornChild([]);
    let environment: NodeJS.ProcessEnv = {};
    child.kill = () => {
      Object.assign(child, { exitCode: 0 });
      child.emit('exit', 0, null);
      child.stdout?.emit('end');
      child.stderr?.emit('end');
      child.emit('close', 0, null);
      return true;
    };
    if (second === 'completed') {
      // This valid peer exits normally from stdin EOF; a signal is not persistence-flush proof.
      const stdin = new PassThrough();
      Object.assign(child, { stdin });
      stdin.once('finish', () => {
        Object.assign(child, { exitCode: 0 });
        child.emit('exit', 0, null);
        child.stdout?.emit('end');
        child.stderr?.emit('end');
        child.emit('close', 0, null);
      });
    }
    const module = failingModule('prompt');
    const client = module.OpenCode.make({ baseUrl: 'http://127.0.0.1:9' });
    let turn = 0;
    let history: object[] = [];
    client.session.prompt = async () => {
      turn += 1;
      if (turn === 1 || second === 'new' || second === 'completed')
        history = [
          ...history,
          { id: `user-${turn}`, type: 'user' },
          {
            id: `answer-${turn}`,
            type: 'assistant',
            finish: turn === 1 || second === 'completed' ? 'stop' : 'error',
            content: [{ type: 'text', text: 'answer' }, ...parts],
          },
          {
            id: `idle-${turn}`,
            type: 'idle',
            outcome: turn === 1 || second === 'completed' ? 'succeeded' : 'failed',
          },
        ];
      if (turn === 1 && second === 'failed')
        history = [
          { id: 'user-1', type: 'user' },
          { id: 'idle-1', type: 'idle', outcome: 'failed' },
        ];
      return { id: `user-${turn}` };
    };
    client.session.get = async () => ({
      id: 'sess-1',
      model: { id: 'prompt-model', providerID: OPENCODE_PROVIDER_ID },
      time: { idle: Number.MAX_SAFE_INTEGER },
      outcome:
        (turn === 1 && second !== 'failed') || second === 'completed' ? 'succeeded' : 'failed',
    });
    client.message.list = async (input) =>
      ({
        cursor: {},
        data: input.order === 'desc' ? [...history].reverse() : [...history],
      }) as never;
    module.OpenCode.make = () => client;
    const adapter = createOpenCodeAdapter({
      loadClient: async () => module,
      resolveBinary: () => '/unused',
      spawnServer: (_binary, _args, options) => {
        environment = options.env;
        return child;
      },
    });
    return { adapter, child, client, layout, creds, environment: () => environment };
  }

  // #529 consensus ruling scopes the boundary to the immediately preceding admitted Turn.
  for (const corruption of ['changed terminal', 'missing terminal', 'missing anchor'] as const) {
    it(`#529 fences ${corruption} inside the preceding published Turn before another prompt`, async () => {
      const f = timelineFixture('completed');
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      await complete(session, turnInput(f.layout, f.creds, 'boundary-first', 'prompt-model'));
      await complete(session, turnInput(f.layout, f.creds, 'boundary-second', 'prompt-model'));
      const list = f.client.message.list;
      f.client.message.list = async (...args) => {
        const response = await list(...args);
        return {
          ...response,
          data: response.data
            .filter((row) =>
              corruption === 'missing terminal'
                ? row.id !== 'answer-2'
                : corruption === 'missing anchor'
                  ? row.id !== 'user-2'
                  : true
            )
            .map((row) =>
              corruption === 'changed terminal' && row.id === 'answer-2'
                ? { ...row, finish: 'length' }
                : row
            ),
        } as never;
      };
      const prompt = vi.spyOn(f.client.session, 'prompt');
      await expect(
        session.startTurn(turnInput(f.layout, f.creds, 'boundary-refused', 'prompt-model'))
      ).rejects.toThrow();
      expect(prompt).not.toHaveBeenCalled();
      expect(session.childState()).toBe('absent');
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    });
  }

  for (const olderChange of ['changed', 'removed'] as const) {
    it(`#529 allows ${olderChange} older history after the next Turn was published`, async () => {
      const f = timelineFixture('completed');
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      await complete(session, turnInput(f.layout, f.creds, 'older-first', 'prompt-model'));
      await complete(session, turnInput(f.layout, f.creds, 'older-second', 'prompt-model'));
      const list = f.client.message.list;
      f.client.message.list = async (...args) => {
        const response = await list(...args);
        return {
          ...response,
          data: response.data
            .filter(
              (row) =>
                olderChange !== 'removed' || !['user-1', 'answer-1', 'idle-1'].includes(row.id)
            )
            .map((row) =>
              olderChange === 'changed' && row.id === 'answer-1'
                ? { ...row, content: [{ type: 'text', text: 'native-owned older revision' }] }
                : row
            ),
        } as never;
      };
      const result = await complete(
        session,
        turnInput(f.layout, f.creds, 'older-followup', 'prompt-model')
      );
      expect(result.assistantText).toBe('answer');
      expect(session.childState()).toBe('running');
    });
  }

  it('installs explicit supported V2 bounded-output controls in both native configuration layers', async () => {
    const f = timelineFixture('new');
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    expect(
      (
        await (
          await session.startTurn(turnInput(f.layout, f.creds, 'bounded-output', 'prompt-model'))
        ).settled
      ).status
    ).toBe('completed');
    const environment = f.environment();
    // Bounded Context And Output Domains requires V2 controls; preserve the pinned native defaults.
    const expected = {
      tool_output: { max_lines: 2000, max_bytes: 50 * 1024 },
      media: {
        image: {
          auto_resize: true,
          max_width: 2000,
          max_height: 2000,
          max_base64_bytes: 5 * 1024 * 1024,
        },
      },
    };
    const inline = JSON.parse(environment.OPENKIT_OPENCODE_CONFIG!);
    const explicit = JSON.parse(readFileSync(environment.OPENCODE_CONFIG!, 'utf8'));
    expect.soft(inline).toMatchObject(expected);
    expect.soft(explicit).toMatchObject(expected);
  });

  // RET Native Transcripts And Runtime Logs: retain native rows before projection and share the pipe bound.
  it('RET E5 preserves original native row fields and order before assistant selection', async () => {
    const part = { type: 'reasoning', text: 'E5 native-only α', extra: { ordered: [3, null, 1] } };
    const f = timelineFixture('new', [part]);
    f.client.session.list = async () => ({ cursor: {}, data: [] });
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const received: Array<{ record: RuntimeObservation; body?: Buffer }> = [];
    const input = turnInput(f.layout, f.creds, 'native-rows', 'prompt-model');
    const active = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        captureCoverage: { scope: 'task', value: 'on' },
        ...{ nativeLogMaxBytes: 7, authoredVersion: '2.2.5' },
        emit: async (record, body) => {
          received.push({ record, ...(body ? { body: Buffer.from(body) } : {}) });
        },
      },
    });
    expect((await active.settled).assistantText).toBe('answer');
    const expected = Buffer.from(
      JSON.stringify({
        id: 'answer-1',
        type: 'assistant',
        finish: 'stop',
        content: [{ type: 'text', text: 'answer' }, part],
      })
    );
    const native = received.filter(
      ({ record, body }) => record.fact.kind === 'native-transcript' && body
    );
    const retained = Buffer.concat(native.map(({ body }) => body!));
    expect(retained.includes(expected)).toBe(true);
    const positions = [
      Buffer.from('{"id":"user-1","type":"user"}'),
      expected,
      Buffer.from('{"id":"idle-1","type":"idle","outcome":"succeeded"}'),
    ].map((bytes) => retained.indexOf(bytes));
    expect(positions.every((position) => position >= 0)).toBe(true);
    // RET E5 retains the original DESC response order before chronological interpretation.
    expect(positions).toEqual([...positions].sort((a, b) => b - a));
    expect(
      native.every(
        ({ record }) =>
          record.content.state === 'expected' && record.content.boundary === 'native-content-v1'
      )
    ).toBe(true);
    expect(
      native.every(
        ({ record }) =>
          record.fact.native?.harness === 'opencode' && record.fact.native.measuredVersion === null
      )
    ).toBe(true);
    expect(
      received.some(
        ({ record }) => record.fact.family === 'child-content' && record.fact.coverage === 'ended'
      )
    ).toBe(true);
    expect(
      received.some(
        ({ record }) =>
          record.fact.family === 'child-content' && record.fact.coverage === 'unsupported'
      )
    ).toBe(false);
  });

  it('RET E5 bounds stderr and stdout logs together while exempting native transcripts', async () => {
    const f = timelineFixture('new');
    const original = f.client.session.prompt;
    f.client.session.prompt = async (...args) => {
      f.child.stderr?.emit('data', Buffer.from([0x61, 0, 0x62]));
      f.child.stdout?.emit('data', Buffer.from([0xe2, 0x82]));
      f.child.stdout?.emit('data', Buffer.from([0xac, 0x63, 0x64, 0x65]));
      return original(...args);
    };
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const received: Array<{ record: RuntimeObservation; body?: Buffer }> = [];
    const input = turnInput(f.layout, f.creds, 'native-pipes', 'prompt-model');
    const active = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        captureCoverage: { scope: 'task', value: 'on' },
        ...{ nativeLogMaxBytes: 7, authoredVersion: '2.2.5' },
        emit: async (record, body) => {
          received.push({ record, ...(body ? { body: Buffer.from(body) } : {}) });
        },
      },
    });
    expect((await active.settled).status).toBe('completed');
    const logs = received.filter(({ record, body }) => record.fact.kind === 'runtime-log' && body);
    expect(Buffer.concat(logs.map(({ body }) => body!))).toEqual(
      Buffer.from([0x61, 0, 0x62, 0xe2, 0x82, 0xac, 0x63])
    );
    expect(
      Buffer.concat(
        logs
          .filter(({ record }) => record.fact.native?.logSource === 'stderr')
          .map(({ body }) => body!)
      )
    ).toEqual(Buffer.from([0x61, 0, 0x62]));
    expect(
      Buffer.concat(
        logs
          .filter(({ record }) => record.fact.native?.logSource === 'stdout-log')
          .map(({ body }) => body!)
      )
    ).toEqual(Buffer.from([0xe2, 0x82, 0xac, 0x63]));
    expect(
      received.some(
        ({ record }) =>
          record.fact.kind === 'runtime-log' &&
          record.fact.reason === 'limit-exceeded' &&
          record.fact.native?.omittedBytes === 2
      )
    ).toBe(true);
    expect(
      received.some(
        ({ record, body }) => record.fact.kind === 'native-transcript' && body && body.length > 7
      )
    ).toBe(true);
  });

  /**
   * Supplies native SDK pages to the real adapter; the second parent poll changes only source data.
   * Existing child rows precede prompt admission, and only native parent declarations grant reachability.
   */
  function e5ChildFixture(
    fault?:
      | 'wrong-parent'
      | 'malformed'
      | 'cyclic'
      | 'replaced'
      | 'missing'
      | 'read-failure'
      | 'session-pages'
      | 'message-pages'
  ) {
    const f = timelineFixture('new');
    let prompted = false;
    let poll = 0;
    const oldChild = {
      id: 'child-before',
      type: 'user',
      time: { created: 1 },
      text: 'PRE-LAUNCH CHILD',
    };
    const oldNested = {
      id: 'nested-before',
      type: 'user',
      time: { created: 1 },
      text: 'PRE-LAUNCH NESTED',
    };
    const childRows = [
      {
        id: 'child-answer',
        type: 'assistant',
        time: { created: 2 },
        agent: 'build',
        model: { id: 'prompt-model', providerID: OPENCODE_PROVIDER_ID },
        finish: 'stop',
        content: [{ type: 'reasoning', text: 'child native reasoning' }],
        future: { exact: [3, null, 1], spacing: '  preserve  ' },
      },
      {
        id: 'child-idle',
        type: 'idle',
        time: { created: 3 },
        outcome: 'succeeded',
        future: { detail: 'child tail' },
      },
    ];
    const nestedRows = [
      {
        id: 'nested-answer',
        type: 'assistant',
        time: { created: 2 },
        agent: 'build',
        model: { id: 'prompt-model', providerID: OPENCODE_PROVIDER_ID },
        finish: 'stop',
        content: [{ type: 'text', text: 'nested native answer' }],
        future: { original: 'nested-only', ordered: ['b', 'a'] },
      },
    ];
    const poison = {
      id: 'foreign-answer',
      type: 'user',
      time: { created: 4 },
      text: 'FOREIGN OR REPLACED SOURCE',
    };
    const prompt = f.client.session.prompt;
    f.client.session.prompt = vi.fn(async (...args) => {
      prompted = true;
      return prompt(...args);
    });
    f.client.session.create = vi.fn(f.client.session.create);
    const get = f.client.session.get;
    f.client.session.get = async (...args) => {
      const info = await get(...args);
      if (prompted) poll += 1;
      return { ...info, time: { ...info.time, idle: poll === 1 ? 0 : Number.MAX_SAFE_INTEGER } };
    };
    // SessionInfo.parentID, not a send/wait receiver or an unfiltered global list, is the edge.
    const listing = vi.fn(async (input?: { parentID?: string | null; cursor?: string }) => {
      const parent = input?.parentID;
      let data: object[] =
        parent === 'sess-1'
          ? [{ id: 'child-1', parentID: 'sess-1' }]
          : parent === 'child-1'
            ? [{ id: 'nested-1', parentID: 'child-1' }]
            : parent === 'nested-1'
              ? []
              : [{ id: 'unrelated-1', parentID: 'other-root' }];
      if (poll >= 2) {
        if (fault === 'wrong-parent' && parent === 'sess-1')
          data = [{ id: 'child-1', parentID: 'other-root' }];
        if (fault === 'malformed' && parent === 'sess-1') data = [{ id: 42, parentID: 'sess-1' }];
        if (fault === 'cyclic' && parent === 'nested-1')
          data = [{ id: 'sess-1', parentID: 'nested-1' }];
        if (fault === 'replaced') {
          if (parent === 'sess-1') data = [{ id: 'nested-1', parentID: 'sess-1' }];
          if (parent === 'nested-1') data = [{ id: 'child-1', parentID: 'nested-1' }];
          if (parent === 'child-1') data = [];
        }
        if (fault === 'missing' && parent === 'sess-1') data = [];
        if (fault === 'session-pages' && parent === 'sess-1') {
          const page = Number(input?.cursor ?? 0);
          return { data: [], cursor: page < 1024 ? { next: String(page + 1) } : {} };
        }
      }
      return {
        data: data.map((row) => ({
          projectID: 'native-project',
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1, updated: 2 },
          location: { directory: f.layout.work },
          ...row,
        })),
        cursor: {},
      };
    });
    f.client.session.list = listing as typeof f.client.session.list;
    const messages = f.client.message.list;
    const reading = vi.fn(async (...args: Parameters<typeof messages>) => {
      const input = args[0];
      if (input.sessionID === 'sess-1') return messages(...args);
      if (poll >= 2 && input.sessionID === 'child-1') {
        if (fault === 'read-failure') throw new Error('Native child message source disappeared.');
        if (fault === 'message-pages') {
          const page = Number(input.cursor ?? 0);
          return {
            data: [
              {
                id: `bounded-${page}`,
                type: 'user',
                time: { created: 4 },
                text: 'bounded native page',
              },
            ],
            cursor: page < 1024 ? { next: String(page + 1) } : {},
          } as never;
        }
      }
      const rows =
        input.sessionID === 'child-1'
          ? [oldChild, ...(prompted ? childRows : [])]
          : input.sessionID === 'nested-1'
            ? [oldNested, ...(prompted ? nestedRows : [])]
            : [poison];
      if (
        poll >= 2 &&
        fault &&
        ['wrong-parent', 'malformed', 'cyclic', 'replaced', 'missing'].includes(fault)
      )
        rows.push(poison);
      return { cursor: {}, data: rows } as never;
    });
    f.client.message.list = reading;
    return { ...f, childRows, nestedRows, oldChild, oldNested, poison, listing, reading };
  }

  // RET Native Transcripts And Runtime Logs: include available children, exact native association and version provenance.
  it('RET E5 includes declared nested children with exact bytes, pre-launch watermarks and actual parentage', async () => {
    const f = e5ChildFixture();
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const received: Array<{ record: RuntimeObservation; body?: Buffer; afterSettlement: boolean }> =
      [];
    let settled = false;
    const input = turnInput(f.layout, f.creds, 'native-child-tree', 'prompt-model');
    const active = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        captureCoverage: { scope: 'task', value: 'on' },
        ...{ nativeLogMaxBytes: 7, authoredVersion: '2.2.5-authored' },
        emit: async (record, body) => {
          received.push({
            record,
            ...(body ? { body: Buffer.from(body) } : {}),
            afterSettlement: settled,
          });
        },
      },
    });
    const result = await active.settled.then((value) => {
      settled = true;
      return value;
    });
    expect(result.status).toBe('completed');
    const native = received.filter(
      ({ record, body }) => record.fact.kind === 'native-transcript' && body
    );
    const bytes = Buffer.concat(native.map(({ body }) => body!));
    // Compare native row bytes and order before any JSON parse or semantic projection.
    const childBytes = f.childRows.map((row) => Buffer.from(JSON.stringify(row)));
    const nestedBytes = f.nestedRows.map((row) => Buffer.from(JSON.stringify(row)));
    expect(bytes.includes(Buffer.concat(childBytes))).toBe(true);
    expect(bytes.includes(Buffer.concat(nestedBytes))).toBe(true);
    expect(childBytes.map((row) => bytes.indexOf(row))).toEqual(
      [...childBytes.map((row) => bytes.indexOf(row))].sort((a, b) => a - b)
    );
    for (const row of [f.oldChild, f.oldNested, f.poison])
      expect(bytes.includes(Buffer.from(JSON.stringify(row)))).toBe(false);
    expect(native.every(({ afterSettlement }) => !afterSettlement)).toBe(true);
    const child = native.find(({ body }) => body!.includes(childBytes[0]!))!.record;
    const nested = native.find(({ body }) => body!.includes(nestedBytes[0]!))!.record;
    for (const [record, expected] of [
      [child, Buffer.concat(childBytes)],
      [nested, Buffer.concat(nestedBytes)],
    ] as const)
      expect(
        Buffer.concat(
          native
            .filter(({ record: observed }) => observed.sourceRef === record.sourceRef)
            .map(({ body }) => body!)
        )
      ).toEqual(expected);
    const root = received.find(
      ({ record }) => record.fact.kind === 'origin' && record.fact.phase === 'started'
    )!.record.fact.runtimeOriginRef;
    const origins = received.filter(({ record }) => record.fact.kind === 'origin');
    expect(origins.map(({ record }) => record.fact)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runtimeOriginRef: child.fact.runtimeOriginRef,
          parentRuntimeOriginRef: root,
        }),
        expect.objectContaining({
          runtimeOriginRef: nested.fact.runtimeOriginRef,
          parentRuntimeOriginRef: child.fact.runtimeOriginRef,
        }),
      ])
    );
    expect(new Set([root, child.fact.runtimeOriginRef, nested.fact.runtimeOriginRef]).size).toBe(3);
    expect(child.sourceRef).not.toBe(nested.sourceRef);
    for (const record of [child, nested]) {
      expect(record.content).toMatchObject({ state: 'expected', boundary: 'native-content-v1' });
      expect(record.fact.native).toMatchObject({
        harness: 'opencode',
        authoredVersion: '2.2.5-authored',
        measuredVersion: null,
      });
    }
    expect(
      f.listing.mock.calls.every(([input]) =>
        ['sess-1', 'child-1', 'nested-1'].includes(input!.parentID!)
      )
    ).toBe(true);
    expect(f.reading.mock.calls.some(([input]) => input.sessionID === 'unrelated-1')).toBe(false);
    expect(f.client.session.create).toHaveBeenCalledTimes(1);
    expect(f.client.session.prompt).toHaveBeenCalledTimes(1);
    expect(
      received.some(
        ({ record }) =>
          record.fact.family === 'child-content' && record.fact.coverage === 'unsupported'
      )
    ).toBe(false);
  });

  // RET Capture Coverage: source faults and bounds declare gaps, preserve admitted prefixes and cannot assert complete child history.
  it.each([
    { fault: 'wrong-parent', reason: 'malformed-frame' },
    { fault: 'malformed', reason: 'malformed-frame' },
    { fault: 'cyclic', reason: 'malformed-frame' },
    { fault: 'replaced', reason: 'malformed-frame' },
    { fault: 'missing', reason: 'collector-failed' },
    { fault: 'read-failure', reason: 'collector-failed' },
    { fault: 'session-pages', reason: 'limit-exceeded' },
    { fault: 'message-pages', reason: 'limit-exceeded' },
  ] as const)(
    'RET E5 declares a $fault child-source gap without losing the admitted prefix',
    async ({ fault, reason }) => {
      const f = e5ChildFixture(fault);
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      const received: Array<{ record: RuntimeObservation; body?: Buffer }> = [];
      const input = turnInput(f.layout, f.creds, `child-gap-${fault}`, 'prompt-model');
      const active = await session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          captureCoverage: { scope: 'task', value: 'on' },
          ...{ nativeLogMaxBytes: 7, authoredVersion: '2.2.5' },
          emit: async (record, body) => {
            received.push({ record, ...(body ? { body: Buffer.from(body) } : {}) });
          },
        },
      });
      expect((await active.settled).status).toBe('completed');
      const coverage = received.filter(({ record }) => record.fact.family === 'child-content');
      expect(
        coverage.some(
          ({ record }) => record.fact.coverage === 'unavailable' && record.fact.reason === reason
        )
      ).toBe(true);
      expect(
        coverage.some(({ record }) => ['unsupported', 'ended'].includes(record.fact.coverage ?? ''))
      ).toBe(false);
      const bytes = Buffer.concat(
        received
          .filter(({ record, body }) => record.fact.kind === 'native-transcript' && body)
          .map(({ body }) => body!)
      );
      expect(
        bytes.includes(Buffer.from(f.childRows.map((row) => JSON.stringify(row)).join('')))
      ).toBe(true);
      expect(
        bytes.includes(Buffer.from(f.nestedRows.map((row) => JSON.stringify(row)).join('')))
      ).toBe(true);
      for (const row of [f.oldChild, f.oldNested, f.poison])
        expect(bytes.includes(Buffer.from(JSON.stringify(row)))).toBe(false);
      expect(
        f.reading.mock.calls.some(
          ([input]) => input.sessionID === 'other-root' || input.sessionID === 'unrelated-1'
        )
      ).toBe(false);
      expect(f.client.session.prompt).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    { exit: 'owned stop', diagnostic: 'OpenCode assistant finish is unknown.' },
    { exit: 'unexpected exit', diagnostic: 'Resident host ended during the Turn.' },
  ])('preserves the deciding cause through the shared Turn after $exit', async (testCase) => {
    const f = timelineFixture('new');
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    let prompted = false;
    const prompt = f.client.session.prompt;
    f.client.session.prompt = async (input) => {
      const result = await prompt(input);
      prompted = true;
      return result;
    };
    const get = f.client.session.get;
    f.client.session.get = async (...args) => {
      if (prompted) {
        await ready;
        if (testCase.exit === 'unexpected exit') {
          Object.assign(f.child, { exitCode: 17 });
          f.child.emit('exit', 17, null);
          f.child.emit('close', 17, null);
        }
      }
      return get(...args);
    };
    const list = f.client.message.list;
    f.client.message.list = async (...args) => {
      const response = await list(...args);
      return {
        ...response,
        data: response.data.map((row) =>
          row.type === 'assistant' ? { ...row, finish: 'mystery' } : row
        ),
      } as never;
    };
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const unexpectedExit = vi.fn();
    void session.exited.then(unexpectedExit);
    const lineage = {
      agentSessionId: 'as_00000000-0000-76f1-a900-7cc7b6acc18c',
      packageSnapshotId: 'pkg-owned-stop',
      requestId: 'req-owned-stop',
      threadId: 'th_00000000-0000-79de-8040-f554386267ad',
      turnId: 'tu_00000000-0000-7f8a-b8c9-d153483d39f0',
      workspaceId: 'ws_00000000-0000-735c-bd4b-c71fce1d4dd7',
    };
    const packagePath = join(f.layout.root, 'owned-stop-package.json');
    const sessionDir = join(f.layout.root, 'owned-stop-capture');
    writeFileSync(
      packagePath,
      JSON.stringify({
        control: {
          adapter: { kind: 'openkit-worker-shim', targetRuntime: 'opencode' },
          mode: 'sandbox-integration',
          bindings: {
            capabilities: {
              pathPrefix: '/capabilities/',
              tokenRef: 'runtime://openkit/capability-token',
            },
            inference: { pathPrefix: '/inference/', tokenRef: 'runtime://openkit/inference-token' },
            workerControl: {
              pathPrefix: '/worker-control/',
              tokenRef: 'runtime://openkit/worker-control-token',
            },
          },
        },
        extensions: { openkit: { turnInput: 'Collect this Turn.' } },
        llm: {
          mode: 'gateway',
          preferredLogicalModelId: 'prompt-model',
          routes: [
            {
              ...acceptedRoute(f.creds, 'prompt-model'),
              endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
            },
          ],
        },
        observability: { captureCoverage: { scope: 'server', value: 'off' } },
        runtime: { command: { argv: ['openkit-worker-shim'], workingDirectory: f.layout.work } },
        scope: lineage,
      })
    );
    const finals: Array<Record<string, unknown>> = [];
    const fetch: WorkerControlFetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith('/events/append') && body.record.event.type === 'worker.ready') release();
      if (url.endsWith('/final-status')) finals.push(body.body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
      };
    };
    const result = await nativeTestBound(
      runResidentTurn({
        adapterId: 'opencode',
        credentialValues: [],
        environment: {},
        fetch,
        integration: {
          ready: Promise.resolve(),
          bindTurnRouteTokens() {},
          clearTurnRouteTokens() {},
          drainTurn: async () => 0,
        } as unknown as SandboxIntegrationClient,
        lineage,
        nativeEnvironment: null,
        onStarted() {},
        packagePath,
        resident: session,
        runtimeEnvironmentNames: new Set(),
        sessionDir,
        signal: new AbortController().signal,
        tokens: {
          capabilityToken: 'owned-stop-capability',
          controlToken: 'owned-stop-control',
          inferenceToken: 'owned-stop-inference',
        },
        turnDirectory: join(f.layout.root, 'owned-stop-turn'),
      }).catch((error: unknown) => error),
      2_000,
      'The shared Turn did not settle after native stop proof.'
    );
    expect(finals).toEqual([
      expect.objectContaining({
        status: 'failed',
        stopReason: 'error',
        diagnostics: expect.objectContaining({ native: testCase.diagnostic }),
      }),
    ]);
    expect(session.childState()).toBe('absent');
    if (testCase.exit === 'owned stop') {
      expect(result).toMatchObject({ status: 'failed', nativeEvidence: { processExited: true } });
      expect(unexpectedExit).not.toHaveBeenCalled();
    } else {
      expect(result).toBeInstanceOf(Error);
      expect(unexpectedExit).toHaveBeenCalledOnce();
    }
  });

  it.each([
    {
      capture: 'off' as const,
      code: 'worker_control_lease_not_live',
      status: 403,
      owned: true,
      admitted: true,
    },
    {
      capture: 'on' as const,
      code: 'worker_control_lease_not_live',
      status: 403,
      owned: true,
      admitted: true,
    },
    {
      capture: 'on' as const,
      code: 'worker_control_lease_not_live',
      status: 403,
      owned: false,
      admitted: false,
    },
    {
      capture: 'on' as const,
      code: 'worker_control_lease_not_live',
      status: 401,
      owned: true,
      admitted: false,
    },
    {
      capture: 'on' as const,
      code: 'worker_control_revoked',
      status: 403,
      owned: true,
      admitted: false,
    },
  ])(
    'composes OpenCode publication refusal $code/$status with capture=$capture and owned=$owned',
    async (testCase) => {
      const f = timelineFixture('new');
      const controller = new AbortController();
      let prompted = false;
      let nativeInterrupted = false;
      let releasePublication!: () => void;
      const release = new Promise<void>((resolve) => {
        releasePublication = resolve;
      });
      let enteredPublication!: () => void;
      const entered = new Promise<void>((resolve) => {
        enteredPublication = resolve;
      });
      let readyAccepted!: () => void;
      const ready = new Promise<void>((resolve) => {
        readyAccepted = resolve;
      });
      let observedInterrupt!: () => void;
      const interruption = new Promise<void>((resolve) => {
        observedInterrupt = resolve;
      });
      f.client.session.prompt = async () => {
        prompted = true;
        return { id: 'user-1' };
      };
      f.client.session.get = async () => {
        if (prompted) await ready;
        return {
          id: 'sess-1',
          model: { id: 'prompt-model', providerID: OPENCODE_PROVIDER_ID },
          time: { idle: nativeInterrupted ? Number.MAX_SAFE_INTEGER : 0 },
          ...(nativeInterrupted ? { outcome: 'interrupted' } : {}),
        };
      };
      f.client.message.list = async (input) => {
        const data = !prompted
          ? []
          : [
              { id: 'user-1', type: 'user' },
              {
                id: 'answer-1',
                type: 'assistant',
                content: [{ type: 'text', text: 'Partial native evidence.' }],
                ...(nativeInterrupted ? { finish: 'error' } : {}),
              },
              ...(nativeInterrupted
                ? [{ id: 'idle-1', type: 'idle', outcome: 'interrupted' }]
                : []),
            ];
        return { cursor: {}, data: input.order === 'desc' ? data.reverse() : data } as never;
      };
      const nativeInterrupt = vi
        .spyOn(f.client.session, 'interrupt')
        .mockImplementation(async () => {
          nativeInterrupted = true;
          observedInterrupt();
          return { interrupted: true } as never;
        });
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      let nativeSettlement: Promise<WorkerAdapterResult> | undefined;
      const startTurn = session.startTurn.bind(session);
      vi.spyOn(session, 'startTurn').mockImplementation(async (input) => {
        const turn = await startTurn(input);
        nativeSettlement = turn.settled;
        return turn;
      });
      const publication = vi.spyOn(WorkerTranscriptWriter.prototype, 'writeObservation');
      const lineage = {
        agentSessionId: 'as_00000000-0000-76f1-a900-7cc7b6acc18c',
        packageSnapshotId: 'pkg-composed',
        requestId: 'req-composed',
        threadId: 'th_00000000-0000-79de-8040-f554386267ad',
        turnId: 'tu_00000000-0000-7f8a-b8c9-d153483d39f0',
        workspaceId: 'ws_00000000-0000-735c-bd4b-c71fce1d4dd7',
      };
      const packagePath = join(f.layout.root, 'composed-package.json');
      const sessionDir = join(f.layout.root, 'composed-capture');
      const eventPath = join(sessionDir, 'events.jsonl');
      writeFileSync(
        packagePath,
        JSON.stringify({
          control: {
            adapter: { kind: 'openkit-worker-shim', targetRuntime: 'opencode' },
            mode: 'sandbox-integration',
            bindings: {
              capabilities: {
                pathPrefix: '/capabilities/',
                tokenRef: 'runtime://openkit/capability-token',
              },
              inference: {
                pathPrefix: '/inference/',
                tokenRef: 'runtime://openkit/inference-token',
              },
              workerControl: {
                pathPrefix: '/worker-control/',
                tokenRef: 'runtime://openkit/worker-control-token',
              },
            },
          },
          extensions: { openkit: { turnInput: 'Collect the addressed Turn.' } },
          llm: {
            mode: 'gateway',
            preferredLogicalModelId: 'prompt-model',
            routes: [
              {
                ...acceptedRoute(f.creds, 'prompt-model'),
                endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
              },
            ],
          },
          observability: { captureCoverage: { scope: 'server', value: testCase.capture } },
          runtime: { command: { argv: ['openkit-worker-shim'], workingDirectory: f.layout.work } },
          scope: lineage,
        })
      );
      const requests: Array<{ url: string; body: string }> = [];
      const accepted: unknown[] = [];
      const finals: Array<{ sequence: number; body: Record<string, unknown> }> = [];
      const sealedAtFinal: string[] = [];
      let refusedSequence: number | undefined;
      const fetch: WorkerControlFetch = async (url, init) => {
        requests.push({ url, body: init.body });
        const body = JSON.parse(init.body);
        if (url.endsWith('/events/append')) {
          const record = body.record;
          if (
            record.event.type === 'observation.recorded' &&
            record.event.data.fact.kind === 'assistant'
          ) {
            refusedSequence ??= record.sequence;
            enteredPublication();
            return {
              ok: false,
              status: testCase.status,
              text: async () => {
                await release;
                return JSON.stringify({ code: testCase.code });
              },
            };
          }
          accepted.push(record);
          if (record.event.type === 'worker.ready') readyAccepted();
        }
        if (url.endsWith('/final-status')) {
          finals.push(body);
          sealedAtFinal.push(readFileSync(eventPath, 'utf8'));
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
        };
      };
      const result = runResidentTurn({
        adapterId: 'opencode',
        credentialValues: [],
        environment: {},
        fetch,
        integration: {
          ready: Promise.resolve(),
          bindTurnRouteTokens() {},
          clearTurnRouteTokens() {},
          drainTurn: async () => 0,
        } as unknown as SandboxIntegrationClient,
        lineage,
        nativeEnvironment: null,
        onStarted() {},
        packagePath,
        resident: session,
        runtimeEnvironmentNames: new Set(),
        sessionDir,
        signal: controller.signal,
        tokens: {
          capabilityToken: 'composed-capability',
          controlToken: 'composed-control',
          inferenceToken: 'composed-inference',
        },
        turnDirectory: join(f.layout.root, 'composed-turn'),
      }).then(
        (result) => ({ result }),
        (error: unknown) => ({ error })
      );
      try {
        await nativeTestBound(
          Promise.race([
            entered,
            result.then((outcome) => {
              throw new Error(
                `The Turn ended before publication entry: ${'error' in outcome && outcome.error instanceof Error ? outcome.error.message : JSON.stringify(outcome)}`
              );
            }),
          ]),
          1_000,
          'The real writer publication did not enter HTTP.'
        );
        const prefix = structuredClone(accepted);
        const enteredRequests = requests.length;
        if (testCase.owned) {
          controller.abort();
          await nativeTestBound(
            interruption,
            1_000,
            'The addressed native interrupt did not enter.'
          );
        }
        releasePublication();
        const outcome = await nativeTestBound(result, 2_000, 'The composed Turn did not settle.');
        const acknowledgements = await Promise.all(
          publication.mock.results.map((call) =>
            Promise.resolve(call.value).then(
              () => null,
              (error: unknown) => error
            )
          )
        );
        expect(acknowledgements).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ code: testCase.code, status: testCase.status }),
          ])
        );
        expect(
          acknowledgements.some(
            (error) =>
              error instanceof WorkerControlError &&
              error.code === testCase.code &&
              error.status === testCase.status
          )
        ).toBe(true);
        expect(accepted).toEqual(prefix);
        expect(
          requests.filter(
            (request) =>
              request.url.endsWith('/events/append') &&
              JSON.parse(request.body).record.sequence === refusedSequence
          )
        ).toHaveLength(1);
        if (testCase.admitted) {
          expect(outcome).toMatchObject({
            result: { status: 'interrupted', nativeEvidence: { nativeTerminal: true } },
          });
          await expect(nativeSettlement).resolves.toMatchObject({
            status: 'interrupted',
            interruptRequested: true,
          });
          expect(nativeInterrupt).toHaveBeenCalledTimes(1);
          expect(requests.slice(enteredRequests).map((request) => request.url)).toEqual([
            '/worker-control/final-status',
          ]);
          const records = readFileSync(eventPath, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
          const terminal = records.at(-1)!;
          expect(terminal.event.data).toMatchObject({
            status: 'interrupted',
            stopReason: 'aborted',
          });
          expect(
            Object.values((terminal.event.data.diagnostics ?? {}) as Record<string, string>).some(
              (value) => /\bincomplete\b/i.test(value)
            )
          ).toBe(true);
          expect(finals).toEqual([
            {
              operation: 'final_status',
              schemaVersion: 2,
              lineage,
              sequence: terminal.sequence,
              body: terminal.event.data,
            },
          ]);
          expect(sealedAtFinal).toEqual([readFileSync(eventPath, 'utf8')]);
        } else {
          if ('result' in outcome) expect(outcome.result.status).toBe('failed');
          else expect(outcome.error).toBeInstanceOf(Error);
          expect(finals.filter((final) => final.body.status === 'interrupted')).toEqual([]);
        }
      } finally {
        readyAccepted();
        releasePublication();
        await result;
        publication.mockRestore();
      }
    }
  );

  describe('owned collector stop boundary', () => {
    const retainedCases = (['off', 'on'] as const).flatMap((capture) =>
      (['assistant', 'origin'] as const).flatMap((boundary) =>
        (['interrupted', 'failed'] as const).map((native) => ({ capture, boundary, native }))
      )
    );

    /** Keeps native correlation and collector rejection separate at the existing SDK-shaped boundary. */
    async function startBoundary(options: {
      capture: 'off' | 'on';
      boundary: 'assistant' | 'origin';
      native: 'interrupted' | 'failed' | 'completed' | 'length';
      fault: Error;
      abortAtSink: boolean;
      requestedBeforeCorrelation?: boolean;
      malformed?: 'duplicate idle' | 'wrong prompt';
    }) {
      const f = timelineFixture('new');
      const controller = new AbortController();
      const prompt = f.client.session.prompt;
      let prompted = false;
      f.client.session.prompt = async (input) => {
        const result = await prompt(input);
        prompted = true;
        return result;
      };
      let releaseCorrelation!: () => void;
      const correlate = new Promise<void>((resolve) => {
        releaseCorrelation = resolve;
      });
      let enteredCorrelation!: () => void;
      const correlating = new Promise<void>((resolve) => {
        enteredCorrelation = resolve;
      });
      const get = f.client.session.get;
      f.client.session.get = async (...args) => {
        const info = await get(...args);
        if (prompted && options.requestedBeforeCorrelation) {
          enteredCorrelation();
          await correlate;
        }
        return {
          ...info,
          outcome:
            options.native === 'completed' || options.native === 'length'
              ? 'succeeded'
              : options.native,
        };
      };
      const list = f.client.message.list;
      f.client.message.list = async (...args) => {
        const response = await list(...args);
        let data = response.data.map((row) =>
          row.type === 'assistant'
            ? {
                ...row,
                finish:
                  options.native === 'completed'
                    ? 'stop'
                    : options.native === 'length'
                      ? 'length'
                      : 'error',
              }
            : row.type === 'idle'
              ? {
                  ...row,
                  outcome:
                    options.native === 'completed' || options.native === 'length'
                      ? 'succeeded'
                      : options.native,
                }
              : row
        );
        if (prompted && options.malformed) {
          controller.abort();
          data =
            options.malformed === 'duplicate idle'
              ? [{ ...data.find((row) => row.type === 'idle'), id: 'unrelated-idle' }, ...data]
              : data.map((row) => (row.type === 'user' ? { ...row, id: 'wrong-prompt' } : row));
        }
        return { ...response, data } as never;
      };
      const nativeInterrupt = vi
        .spyOn(f.client.session, 'interrupt')
        .mockResolvedValue({ interrupted: true } as never);
      const killed = vi.spyOn(f.child, 'kill');
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      const accepted: RuntimeObservation[] = [];
      const rejected: RuntimeObservation[] = [];
      let firstRefusedCall = -1;
      let collectorCallsAtRefusal = -1;
      const collector = vi.spyOn(RuntimeSemanticCapture.prototype, 'emit');
      const emit = vi.fn(async (record: RuntimeObservation) => {
        const selected =
          record.fact.kind === options.boundary &&
          (options.boundary === 'assistant' || record.fact.phase !== 'started');
        if (selected) {
          if (options.abortAtSink) controller.abort();
          if (firstRefusedCall < 0) {
            firstRefusedCall = emit.mock.calls.length - 1;
            collectorCallsAtRefusal = collector.mock.calls.length;
          }
          rejected.push(record);
          throw options.fault;
        }
        accepted.push(record);
      });
      const input = turnInput(f.layout, f.creds, 'collector-boundary', 'prompt-model');
      const turn = await session.startTurn({
        ...input,
        signal: controller.signal,
        runtimeCapture: {
          ...input.runtimeCapture,
          captureCoverage: { scope: 'server', value: options.capture },
          emit,
        },
      });
      let interrupt: Promise<void> | undefined;
      if (options.requestedBeforeCorrelation) {
        await nativeTestBound(correlating, 1_000, 'Native correlation did not enter.');
        controller.abort();
        interrupt = turn.interrupt();
        releaseCorrelation();
      }
      const outcome = await nativeTestBound(
        turn.settled.then(
          (result) => ({ result }),
          (error: unknown) => ({ error })
        ),
        1_000,
        'Collector stop did not settle through the existing native boundary.'
      );
      await interrupt?.catch(() => undefined);
      const collectorCallCount = collector.mock.calls.length;
      collector.mockRestore();
      return {
        ...f,
        controller,
        session,
        nativeInterrupt,
        killed,
        emit,
        accepted,
        rejected,
        firstRefusedCall,
        collectorCallsAtRefusal,
        collectorCallCount,
        outcome,
      };
    }

    it.each(retainedCases)(
      'retains correlated $native at $boundary with capture=$capture after the owned stop',
      async (testCase) => {
        const fault = new RuntimeCaptureStoppedError();
        const f = await startBoundary({ ...testCase, fault, abortAtSink: true });
        expect(f.controller.signal.aborted).toBe(true);
        expect(f.outcome).toMatchObject({
          result: {
            status: testCase.native,
            interruptRequested: false,
            nativeEvidence: { nativeTerminal: true },
          },
        });
        expect(f.rejected).toHaveLength(1);
        await expect(f.emit.mock.results[f.firstRefusedCall]!.value).rejects.toBe(fault);
        expect(f.emit).toHaveBeenCalledTimes(f.firstRefusedCall + 1);
        expect(f.collectorCallCount).toBe(f.collectorCallsAtRefusal);
        expect(f.accepted).not.toContain(f.rejected[0]);
        expect(f.nativeInterrupt).not.toHaveBeenCalled();
        expect(f.killed).not.toHaveBeenCalled();
      }
    );

    it.each(['off', 'on'] as const)(
      'retains an interruption requested before correlation with capture=%s',
      async (capture) => {
        const fault = new RuntimeCaptureStoppedError();
        const f = await startBoundary({
          capture,
          boundary: 'assistant',
          native: 'interrupted',
          fault,
          abortAtSink: false,
          requestedBeforeCorrelation: true,
        });
        expect(f.outcome).toMatchObject({
          result: {
            status: 'interrupted',
            interruptRequested: true,
            nativeEvidence: { nativeTerminal: true },
          },
        });
        expect(f.nativeInterrupt).toHaveBeenCalledTimes(1);
        expect(f.rejected).toHaveLength(1);
        await expect(f.emit.mock.results[f.firstRefusedCall]!.value).rejects.toBe(fault);
        expect(f.emit).toHaveBeenCalledTimes(f.firstRefusedCall + 1);
        expect(f.collectorCallCount).toBe(f.collectorCallsAtRefusal);
        expect(f.killed).not.toHaveBeenCalled();
      }
    );

    const refusedCases = (['off', 'on'] as const).flatMap((capture) => [
      {
        capture,
        failure: 'unowned marker',
        fault: new RuntimeCaptureStoppedError(),
        abortAtSink: false,
      },
      {
        capture,
        failure: 'unknown error',
        fault: new Error('Unrelated collector failure.'),
        abortAtSink: true,
      },
      {
        capture,
        failure: 'same message and name',
        fault: Object.assign(new Error(new RuntimeCaptureStoppedError().message), {
          name: new RuntimeCaptureStoppedError().name,
        }),
        abortAtSink: true,
      },
      {
        capture,
        failure: 'revoked control authority',
        fault: new WorkerControlError('worker_control_revoked', 403, null),
        abortAtSink: true,
      },
    ]);
    it.each(refusedCases)(
      'fails closed for $failure with capture=$capture',
      async ({ capture, fault, abortAtSink }) => {
        const f = await startBoundary({
          capture,
          fault,
          abortAtSink,
          boundary: 'assistant',
          native: 'interrupted',
        });
        if ('result' in f.outcome) {
          expect(f.outcome.result).toMatchObject({ status: 'failed', assistantText: null });
        } else expect(f.outcome.error).toBeInstanceOf(Error);
        expect(f.rejected.length).toBeGreaterThan(0);
        await expect(f.emit.mock.results[f.firstRefusedCall]!.value).rejects.toBe(fault);
        expect(f.session.childState()).toBe('absent');
      }
    );

    it.each(
      (['off', 'on'] as const).flatMap((capture) =>
        (['assistant', 'origin'] as const).flatMap((boundary) =>
          (['completed', 'length'] as const).map((native) => ({ capture, boundary, native }))
        )
      )
    )(
      'fails closed for native $native with lost observations at $boundary and capture=$capture',
      async (testCase) => {
        const fault = new RuntimeCaptureStoppedError();
        const f = await startBoundary({ ...testCase, fault, abortAtSink: true });
        if ('result' in f.outcome)
          expect(f.outcome.result).toMatchObject({ status: 'failed', assistantText: null });
        else expect(f.outcome.error).toBeInstanceOf(Error);
        expect(f.rejected.length).toBeGreaterThan(0);
        await expect(f.emit.mock.results[f.firstRefusedCall]!.value).rejects.toBe(fault);
      }
    );

    it.each(['duplicate idle', 'wrong prompt'] as const)(
      'does not replace malformed %s evidence with cancellation',
      async (malformed) => {
        const f = await startBoundary({
          capture: 'on',
          boundary: 'origin',
          native: 'interrupted',
          fault: new RuntimeCaptureStoppedError(),
          abortAtSink: false,
          malformed,
        });
        expect(f.controller.signal.aborted).toBe(true);
        if ('result' in f.outcome)
          expect(f.outcome.result).toMatchObject({ status: 'failed', assistantText: null });
        else expect(f.outcome.error).toBeInstanceOf(Error);
        expect(f.session.childState()).toBe('absent');
      }
    );
  });

  it.each(['interrupt', 'close'] as const)(
    'removes deferred cold service startup from admission on %s',
    async (action) => {
      const f = timelineFixture('new');
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      Object.assign(f.child, {
        stdin: Object.assign(new EventEmitter(), {
          end: () => {
            f.child.stdout?.emit('end');
            f.child.stderr?.emit('end');
            Object.assign(f.child, { exitCode: 0 });
            f.child.emit('exit', 0, null);
            f.child.emit('close', 0, null);
          },
        }),
      });
      const inspect = vi.spyOn(f.client.config, 'get');
      const prompt = vi.spyOn(f.client.session, 'prompt');
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const occupied = Array.from({ length: LIFECYCLE_DEFAULTS.nativeStartupConcurrency }, () =>
        nativeStartupAdmission.run(() => held)
      );
      const controller = new AbortController();
      const starting = session.startTurn({
        ...turnInput(f.layout, f.creds, 'queued', 'prompt-model'),
        signal: controller.signal,
      });
      const rejected = expect(starting).rejects.toThrow(
        action === 'interrupt' ? 'queued Turn interrupted' : 'closed before startup admission'
      );
      try {
        await expect(
          session.startTurn(turnInput(f.layout, f.creds, 'duplicate', 'prompt-model'))
        ).rejects.toThrow('already has an active Turn');
        if (action === 'interrupt') controller.abort(new Error('queued Turn interrupted'));
        else await expect(session.close()).resolves.toBeUndefined();
        await rejected;
        expect(inspect).not.toHaveBeenCalled();
        expect(prompt).not.toHaveBeenCalled();
      } finally {
        release();
        await Promise.all(occupied);
      }
      expect(inspect).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
    }
  );

  it('preserves correlated succeeded idle with native length as length', async () => {
    const f = timelineFixture('new');
    const list = f.client.message.list.bind(f.client.message);
    f.client.message.list = async (...args) => {
      const response = await list(...args);
      return {
        ...response,
        data: response.data.map((row) =>
          row.type === 'assistant' ? { ...row, finish: 'length' } : row
        ),
      } as never;
    };
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const turn = await session.startTurn(turnInput(f.layout, f.creds, 'length', 'prompt-model'));
    expect(await turn.settled).toMatchObject({ status: 'length', stopReason: 'length' });
  });

  it('reports native terminal, exit, pipe drain and retained close independently', async () => {
    const f = timelineFixture('new');
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    expect(session.nativeEvidence?.()).toEqual({});
    const turn = await session.startTurn(turnInput(f.layout, f.creds, 'first', 'prompt-model'));
    expect((await turn.settled).nativeEvidence).toEqual({
      nativeTerminal: true,
    });
    Object.assign(f.child, { exitCode: 17 });
    f.child.emit('exit', 17, null);
    expect(session.nativeEvidence?.()).toMatchObject({
      nativeTerminal: true,
      processExited: true,
    });
    f.child.emit('close', 17, null);
    expect(session.nativeEvidence?.().pipesDrained).toBe(false);
    f.child.stdout?.emit('end');
    f.child.stderr?.emit('end');
    expect(session.nativeEvidence?.().pipesDrained).toBe(true);
    await expect(session.close()).rejects.toThrow(/drain|flush/);
    expect(session.nativeEvidence?.().persistencePreservingClose).toBe(false);
  });

  it('notifies OpenCode input acceptance once after the correlated prompt reply', async () => {
    const f = timelineFixture('new');
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const prompt = f.client.session.prompt.bind(f.client.session);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const contact = vi.spyOn(f.client.session, 'prompt').mockImplementation(async (...args) => {
      const response = await prompt(...args);
      entered.resolve();
      await release.promise;
      return response;
    });
    const onInputAccepted = vi.fn();
    const pending = session.startTurn({
      ...turnInput(f.layout, f.creds, 'first', 'prompt-model'),
      onInputAccepted,
    });
    await entered.promise;
    try {
      expect(onInputAccepted).toHaveBeenCalledTimes(0);
      expect(contact).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
    }
    const turn = await pending;
    expect(onInputAccepted).toHaveBeenCalledTimes(1);
    await turn.settled;
    expect(onInputAccepted).toHaveBeenCalledTimes(1);
  });

  it('releases only bootstrap services after move drain and before the first prompt', async () => {
    const f = timelineFixture('new');
    const calls: string[] = [];
    f.client.session.move = async () => {
      calls.push('move');
    };
    f.client.experimental.session.wait = async () => {
      calls.push('wait');
    };
    const evict = vi.spyOn(f.client.debug.location, 'evict').mockImplementation(async () => {
      calls.push('evict');
    });
    const prompt = f.client.session.prompt;
    f.client.session.prompt = async (input) => {
      calls.push('prompt');
      return prompt(input);
    };
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const input = turnInput(f.layout, f.creds, 'first', 'prompt-model');
    expect((await (await session.startTurn(input)).settled).status).toBe('completed');
    expect(calls).toEqual(['move', 'wait', 'evict', 'prompt']);
    expect(evict).toHaveBeenCalledWith({
      location: { directory: join(f.layout.stateRoot, 'work') },
    });
    await (await session.startTurn({ ...input, turnId: 'second' })).settled;
    expect(calls).toEqual(['move', 'wait', 'evict', 'prompt', 'prompt']);
    expect(evict).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'keeps active bootstrap services when the Workspace is its alias=%s',
    async (alias) => {
      const f = timelineFixture('new');
      const evict = vi.spyOn(f.client.debug.location, 'evict');
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      const bootstrap = join(f.layout.stateRoot, 'work');
      const workingDirectory = alias ? join(f.layout.stateRoot, 'work-alias') : bootstrap;
      if (alias) symlinkSync(bootstrap, workingDirectory, 'dir');
      const turn = await session.startTurn({
        ...turnInput(f.layout, f.creds, 'first', 'prompt-model'),
        workingDirectory,
      });
      expect((await turn.settled).status).toBe('completed');
      expect(evict).not.toHaveBeenCalled();
    }
  );

  it('releases native exit waiters after completed observation RPCs', async () => {
    const f = timelineFixture('new');
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    // Promise reactions cannot be removed before exit; completed reads must not accumulate them.
    const exitSubscriptions = vi.spyOn(session.exited, 'then');
    const listen = vi.spyOn(AbortSignal.prototype, 'addEventListener');
    try {
      const turn = await session.startTurn(turnInput(f.layout, f.creds, 'first', 'prompt-model'));
      expect((await turn.settled).status).toBe('completed');
      expect(exitSubscriptions).not.toHaveBeenCalled();
      for (const signal of new Set(listen.mock.contexts))
        expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    } finally {
      exitSubscriptions.mockRestore();
      listen.mockRestore();
    }
  });

  it('settles an outstanding observation RPC when native exit is observed', async () => {
    const f = timelineFixture('new');
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<[]>((resolve) => {
      release = () => resolve([]);
    });
    f.client.permission.list = () => {
      entered();
      return held;
    };
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const turn = await session.startTurn(turnInput(f.layout, f.creds, 'first', 'prompt-model'));
    await reading;
    try {
      Object.assign(f.child, { exitCode: 17 });
      f.child.emit('exit', 17, null);
      f.child.emit('close', 17, null);
      await expect(turn.settled).resolves.toMatchObject({
        status: 'failed',
        diagnostics: { native: 'OpenCode server exited during the Turn.' },
      });
      expect(session.childState()).toBe('absent');
    } finally {
      release();
    }
  });

  it('proves a graceful close without reporting unexpected host loss', async () => {
    const f = timelineFixture('new');
    Object.assign(f.child, {
      stdin: Object.assign(new EventEmitter(), {
        end() {
          f.child.stdout?.emit('end');
          f.child.stderr?.emit('end');
          Object.assign(f.child, { exitCode: 0 });
          f.child.emit('exit', 0, null);
          f.child.emit('close', 0, null);
        },
      }),
    });
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const unexpectedExit = vi.fn();
    void session.exited.then(unexpectedExit);
    await session.close();
    expect(session.childState()).toBe('absent');
    expect(session.nativeEvidence?.()).toMatchObject({
      processExited: true,
      pipesDrained: true,
      persistencePreservingClose: true,
    });
    expect(unexpectedExit).not.toHaveBeenCalled();
  });

  it('round-three: interrupt settles held structural finalization with capture off', async () => {
    const f = timelineFixture('new');
    f.client.session.interrupt = async () => ({ interrupted: true }) as never;
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const finalizing = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const observations: RuntimeObservation[] = [];
    const input = turnInput(f.layout, f.creds, 'held-capture', 'prompt-model');
    const turn = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        captureCoverage: { scope: 'server', value: 'off' },
        emit: async (record) => {
          observations.push(record);
          if (record.fact.kind === 'coverage' && record.fact.coverage === 'ended') {
            reached();
            await held;
          }
        },
      },
    });
    try {
      await finalizing;
      const started = performance.now();
      await turn.interrupt(new LifecycleDeadline(120, 80));
      const result = await Promise.race([turn.settled, delay(300).then(() => null)]);
      expect(result).not.toBeNull();
      expect(performance.now() - started).toBeLessThan(500);
      expect(result?.status).toBe('failed');
      expect(result?.nativeEvidence?.nativeTerminal).toBe(true);
      expect(result?.diagnostics?.native).toMatch(/collection|capture/i);
      expect(observations.map((record) => record.fact)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'assistant', phase: 'completed' }),
          expect.objectContaining({
            kind: 'coverage',
            coverage: 'unavailable',
            reason: 'collector-failed',
          }),
        ])
      );
    } finally {
      release();
      await turn.settled.catch(() => undefined);
    }
  });

  it.each(['completion', 'body'] as const)(
    'round-four: accepts only the entered %s sink effect after interrupted settlement',
    async (effect) => {
      const f = timelineFixture('new');
      f.client.session.interrupt = async () => ({ interrupted: true }) as never;
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached!: () => void;
      const entered = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let acceptedEntered!: () => void;
      const acceptedHold = new Promise<void>((resolve) => {
        acceptedEntered = resolve;
      });
      let afterSettlement = false;
      type Acceptance = { record: RuntimeObservation; body?: Uint8Array; afterSettlement: boolean };
      const accepted: Acceptance[] = [];
      let inFlight: Omit<Acceptance, 'afterSettlement'> | undefined;
      // Observe the next collector invocation independently of whether its sink call is suppressed.
      const emissions = vi.spyOn(RuntimeSemanticCapture.prototype, 'emit');
      const input = turnInput(f.layout, f.creds, 'held-acceptance', 'prompt-model');
      const turn = await session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          captureCoverage: { scope: 'server', value: effect === 'body' ? 'on' : 'off' },
          emit: async (record, body) => {
            const selected =
              effect === 'body'
                ? body !== undefined
                : record.fact.kind === 'origin' && record.fact.phase === 'completed';
            if (selected && !inFlight) {
              inFlight = { record, ...(body ? { body } : {}) };
              reached();
              await held;
              accepted.push({ ...inFlight, afterSettlement });
              acceptedEntered();
            } else accepted.push({ record, ...(body ? { body } : {}), afterSettlement });
          },
        },
      });
      const nextInvoked = () =>
        emissions.mock.calls.some(([, fact]) =>
          effect === 'body'
            ? fact.kind === 'origin' && fact.phase === 'completed'
            : fact.kind === 'coverage' && fact.coverage === 'ended'
        );
      try {
        await entered;
        await turn.interrupt(new LifecycleDeadline(120, 80));
        expect((await turn.settled).status).toBe('failed');
        afterSettlement = true;
        expect(
          accepted.some(({ record, body }) => record === inFlight?.record && body === inFlight.body)
        ).toBe(false);
        expect(nextInvoked()).toBe(false);
        expect(
          accepted.some(
            ({ record }) =>
              record.fact.kind === 'coverage' &&
              record.fact.coverage === 'unavailable' &&
              record.fact.reason === 'collector-failed'
          )
        ).toBe(true);
        release();
        await acceptedHold;
        await vi.waitFor(() => expect(nextInvoked()).toBe(true), { timeout: 500, interval: 10 });
        expect(accepted.filter((entry) => entry.afterSettlement)).toEqual([
          { ...inFlight, afterSettlement: true },
        ]);
        if (effect === 'body') expect(Buffer.from(inFlight!.body!).toString()).toBe('answer');
        else expect(inFlight?.record.fact).toMatchObject({ kind: 'origin', phase: 'completed' });
        const nextAccepted = accepted.some(({ record }) =>
          effect === 'body'
            ? record.fact.kind === 'origin' && record.fact.phase === 'completed'
            : record.fact.kind === 'coverage' && record.fact.coverage === 'ended'
        );
        expect(nextAccepted).toBe(false);
      } finally {
        release();
        emissions.mockRestore();
        await turn.settled.catch(() => undefined);
      }
    }
  );

  it('round-three: bounds the structural sink before prompt admission', async () => {
    const f = timelineFixture('new');
    const prompt = vi.spyOn(f.client.session, 'prompt');
    Object.assign(f.child, {
      stdin: Object.assign(new EventEmitter(), {
        end: () => {
          f.child.stdout?.emit('end');
          f.child.stderr?.emit('end');
          Object.assign(f.child, { exitCode: 0 });
          f.child.emit('exit', 0, null);
          f.child.emit('close', 0, null);
        },
      }),
    });
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const preparing = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const input = turnInput(f.layout, f.creds, 'held-preparation', 'prompt-model');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let finished = false;
    const pending = session
      .startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          emit: async () => {
            reached();
            await held;
          },
        },
      })
      .then(
        () => {
          finished = true;
          return null;
        },
        (error: unknown) => {
          finished = true;
          return error;
        }
      );
    try {
      await preparing;
      await vi.advanceTimersByTimeAsync(56_001);
      expect(finished).toBe(true);
      expect(await pending).toBeInstanceOf(Error);
      expect(prompt).not.toHaveBeenCalled();
    } finally {
      release();
      await pending;
      vi.useRealTimers();
    }
  });

  it.each(['stop', 'interrupt'] as const)(
    'round-three: bounds a short-deadline join of a running %s',
    async (owner) => {
      const f = timelineFixture('new');
      const signals: string[] = [];
      let signaled!: () => void;
      const stopping = new Promise<void>((resolve) => {
        signaled = resolve;
      });
      f.child.kill = (signal) => {
        signals.push(String(signal));
        signaled();
        if (signal === 'SIGKILL') {
          Object.assign(f.child, { exitCode: 0 });
          f.child.emit('exit', 0, null);
          f.child.emit('close', 0, null);
        }
        return true;
      };
      f.client.session.get = async () => ({
        id: 'sess-1',
        time: { idle: 0 },
        model: { id: 'prompt-model', providerID: OPENCODE_PROVIDER_ID },
      });
      f.client.session.interrupt = async () => ({ interrupted: true }) as never;
      const adapter = createOpenCodeAdapter({
        loadClient: async () => ({ OpenCode: { make: () => f.client } }),
        resolveBinary: () => '/unused',
        spawnServer: () => f.child,
        stopTimeoutMs: 150,
      });
      const session = await adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      const turn = await session.startTurn(turnInput(f.layout, f.creds, 'joining', 'prompt-model'));
      turn.settled.catch(() => undefined);
      const running = (
        owner === 'stop' ? session.close() : turn.interrupt(new LifecycleDeadline(500, 460))
      ).catch(() => undefined);
      try {
        await stopping;
        const started = performance.now();
        await expect(turn.interrupt(new LifecycleDeadline(30, 10))).rejects.toThrow(
          /timed out|stop|proof/i
        );
        expect(performance.now() - started).toBeLessThan(120);
        expect(signals).toEqual(['SIGTERM']);
        await running;
        expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
      } finally {
        await running;
        await turn.settled.catch(() => undefined);
      }
    }
  );

  it.each(['missing EOF', 'stream error'] as const)(
    'round-three: refuses retaining close with %s',
    async (failure) => {
      const f = timelineFixture('new');
      Object.assign(f.child, {
        stdin: Object.assign(new EventEmitter(), {
          end: () => {
            if (failure === 'stream error') {
              f.child.stdout?.emit('error', new Error('lost native output'));
              f.child.stdout?.emit('end');
              f.child.stderr?.emit('end');
            }
            Object.assign(f.child, { exitCode: 0 });
            f.child.emit('exit', 0, null);
            f.child.emit('close', 0, null);
          },
        }),
      });
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      await expect(session.close()).rejects.toThrow(
        'OpenCode native drain or persistence flush was not proved. ' +
          `(activeTurn=false, normalExit=true, stdoutEof=${failure === 'stream error'}, ` +
          `stderrEof=${failure === 'stream error'}, streamError=${failure === 'stream error'}, ` +
          'stopRequested=false, forcedStop=false)'
      );
      expect(session.nativeEvidence?.().persistencePreservingClose).toBe(false);
    }
  );

  it.each(['off', 'on'] as const)('collects structural metadata with content %s', async (value) => {
    const f = timelineFixture('new');
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const received: Array<{ record: RuntimeObservation; body?: Uint8Array }> = [];
    const input = turnInput(f.layout, f.creds, 'first', 'prompt-model');
    const turn = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        captureCoverage: { scope: 'server', value },
        emit: async (record, body) => {
          received.push({ record, ...(body ? { body } : {}) });
        },
      },
    });
    expect((await turn.settled).status).toBe('completed');
    expect(received.map(({ record }) => record.fact)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'origin', phase: 'started' }),
        expect.objectContaining({ kind: 'assistant', phase: 'completed' }),
        expect.objectContaining({ kind: 'origin', phase: 'completed' }),
      ])
    );
    if (value === 'off') {
      expect(received.some(({ body }) => body)).toBe(false);
      expect(
        received.find(({ record }) => record.fact.kind === 'assistant')?.record.content.state
      ).toBe('off');
    } else {
      expect(
        received.filter(({ body }) => body).map(({ body }) => Buffer.from(body!).toString())
      ).toContain('answer');
    }
    const later: RuntimeObservation[] = [];
    const next = await session.startTurn({
      ...input,
      turnId: 'later',
      runtimeCapture: {
        ...input.runtimeCapture,
        emit: async (record) => {
          later.push(record);
        },
      },
    });
    await next.settled;
    expect(later.filter((record) => record.fact.kind === 'assistant')).toHaveLength(1);
    expect(later.find((record) => record.fact.kind === 'assistant')?.fact.messageRef).not.toBe(
      received.find(({ record }) => record.fact.kind === 'assistant')?.record.fact.messageRef
    );
  });

  it.each(['off', 'on'] as const)(
    'captures native tool structure and admits only safe bodies with content %s',
    async (value) => {
      const f = timelineFixture('new', [
        { type: 'reasoning', text: 'private-reasoning' },
        {
          type: 'tool',
          id: 'call-1',
          name: 'shell',
          state: {
            status: 'completed',
            input: { command: 'echo safe' },
            content: [{ type: 'text', text: 'safe-result' }],
          },
        },
        {
          type: 'tool',
          id: 'call-2',
          name: 'secret-tool',
          state: {
            status: 'error',
            input: { value: 'known-secret' },
            content: [{ type: 'text', text: 'known-secret' }],
          },
        },
        {
          type: 'tool',
          id: 'error-only',
          name: 'shell',
          state: {
            status: 'error',
            input: { command: 'exit 1' },
            error: { type: 'ShellError', message: 'safe-tool-failure' },
          },
        },
        { type: 'tool', id: 'call-3', state: { status: 'unknown' } },
      ]);
      const list = f.client.message.list;
      f.client.message.list = async (input) => {
        const response = await list(input);
        return {
          ...response,
          data: response.data.map((row) =>
            row.id === 'answer-2'
              ? {
                  ...row,
                  error: {
                    type: 'ProviderError',
                    message: `Native generation failed: ${f.creds.inferenceCredential}.`,
                    response: { body: 'private-provider-body' },
                  },
                }
              : row
          ),
        } as typeof response;
      };
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      const received: Array<{ record: RuntimeObservation; body?: Uint8Array }> = [];
      const input = turnInput(f.layout, f.creds, 'first', 'prompt-model');
      const turn = await session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          captureCoverage: { scope: 'server', value },
          credentialValues: ['known-secret'],
          emit: async (record, body) => {
            received.push({ record, ...(body ? { body } : {}) });
          },
        },
      });
      expect((await turn.settled).status).toBe('completed');
      expect(received.map(({ record }) => record.fact)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'tool', phase: 'completed', toolName: 'shell' }),
          expect.objectContaining({ kind: 'tool', phase: 'failed', toolName: 'secret-tool' }),
          expect.objectContaining({
            kind: 'coverage',
            coverage: 'unavailable',
            reason: 'malformed-frame',
          }),
        ])
      );
      const bodies = received
        .filter(({ body }) => body)
        .map(({ body }) => Buffer.from(body!).toString())
        .join(' ');
      expect(bodies).not.toContain('known-secret');
      expect(bodies).not.toContain('private-reasoning');
      if (value === 'off') expect(bodies).toBe('');
      else {
        expect(bodies).toContain('safe-result');
        expect(bodies).toContain('echo safe');
        expect(bodies).toContain('safe-tool-failure');
      }
      const failed = await (await session.startTurn({ ...input, turnId: 'failed-turn' })).settled;
      expect(failed).toMatchObject({
        status: 'failed',
        assistantText: null,
        diagnostics: { native: 'Native generation failed: [redacted].' },
      });
      expect(JSON.stringify(failed)).not.toContain(f.creds.inferenceCredential);
      expect(JSON.stringify(failed)).not.toContain('private-provider-body');
    }
  );

  it.each(['off', 'on'] as const)(
    'publishes running tool structure before native terminal with content %s',
    async (value) => {
      const f = timelineFixture('new', [
        {
          type: 'tool',
          id: 'live-call',
          name: 'shell',
          state: { status: 'running', input: { command: 'echo live' } },
        },
      ]);
      let terminal = false;
      const get = f.client.session.get;
      f.client.session.get = async (input) => {
        const info = await get(input);
        return terminal ? info : { ...info, time: { idle: 0 } };
      };
      const list = f.client.message.list;
      f.client.message.list = async (input) => {
        const response = await list(input);
        return terminal
          ? response
          : {
              ...response,
              data: response.data.map((row) =>
                row.type === 'assistant' ? { ...row, finish: undefined } : row
              ),
            };
      };
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      const received: RuntimeObservation[] = [];
      let observed!: () => void;
      const running = new Promise<void>((resolve) => {
        observed = resolve;
      });
      const input = turnInput(f.layout, f.creds, 'live', 'prompt-model');
      const turn = await session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          captureCoverage: { scope: 'server', value },
          emit: async (record) => {
            received.push(record);
            if (record.fact.kind === 'tool' && record.fact.phase === 'running') observed();
          },
        },
      });
      try {
        await nativeTestBound(
          running,
          500,
          'Running tool metadata did not reach the sink before terminal.'
        );
        expect(session.nativeEvidence?.().nativeTerminal).toBe(false);
        expect(received.map((record) => record.fact)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind: 'assistant', phase: 'running' }),
            expect.objectContaining({ kind: 'tool', phase: 'running' }),
          ])
        );
      } finally {
        terminal = true;
        await turn.settled;
      }
    }
  );

  it('excludes adapter-known credentials from restricted capture even when the shared input omits them', async () => {
    const parts: object[] = [];
    const f = timelineFixture('new', parts);
    const session = await f.adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const password = f.environment().OPENCODE_PASSWORD!;
    expect(password).toBeTruthy();
    parts.push({
      type: 'tool',
      id: 'credential-call',
      name: 'shell',
      state: {
        status: 'completed',
        input: { token: f.creds.inferenceCredential },
        content: [{ type: 'text', text: password }],
      },
    });
    const input = turnInput(f.layout, f.creds, 'first', 'prompt-model');
    const received: Array<{ record: RuntimeObservation; body?: Uint8Array }> = [];
    const turn = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        captureCoverage: { scope: 'server', value: 'on' },
        credentialValues: [],
        emit: async (record, body) => {
          received.push({ record, ...(body ? { body } : {}) });
        },
      },
    });
    expect((await turn.settled).status).toBe('completed');
    const bodies = received
      .filter(({ body }) => body)
      .map(({ body }) => Buffer.from(body!).toString())
      .join(' ');
    expect(bodies).not.toContain(password);
    expect(bodies).not.toContain(f.creds.inferenceCredential);
    expect(
      received.filter(
        ({ record }) =>
          record.content.state === 'unavailable' && record.content.reason === 'credential-excluded'
      )
    ).toHaveLength(4);
  });

  it('gives orderly EOF stop the shared work budget before signal escalation', async () => {
    const f = timelineFixture('new');
    const signals: string[] = [];
    const kill = f.child.kill;
    f.child.kill = (signal) => {
      signals.push(String(signal));
      return kill.call(f.child, signal);
    };
    let timer: NodeJS.Timeout | undefined;
    Object.assign(f.child, {
      stdin: {
        on: () => undefined,
        end: () => {
          timer = setTimeout(() => {
            f.child.stdout?.emit('end');
            f.child.stderr?.emit('end');
            Object.assign(f.child, { exitCode: 0 });
            f.child.emit('exit', 0, null);
            f.child.emit('close', 0, null);
          }, 40);
        },
      },
    });
    const adapter = createOpenCodeAdapter({
      loadClient: async () => failingModule('prompt'),
      resolveBinary: () => '/unused',
      spawnServer: () => f.child,
      stopTimeoutMs: 10,
    });
    const session = await adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    try {
      await expect(session.close()).resolves.toBeUndefined();
      expect(signals).toEqual([]);
      expect(session.nativeEvidence?.()).toMatchObject({
        processExited: true,
        pipesDrained: true,
        persistencePreservingClose: true,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  it('records structural uncertainty when prompt admission is unknown', async () => {
    const f = timelineFixture('new');
    const adapter = createOpenCodeAdapter({
      loadClient: async () => failingModule('prompt'),
      resolveBinary: () => '/unused',
      spawnServer: () => f.child,
    });
    const session = await adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const received: RuntimeObservation[] = [];
    const input = turnInput(f.layout, f.creds, 'first', 'prompt-model');
    const turn = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        emit: async (record) => {
          received.push(record);
        },
      },
    });
    const result = await turn.settled;
    expect(result.nativeEvidence).toMatchObject({ processExited: true });
    expect(result.nativeEvidence).not.toHaveProperty('nativeTerminal');
    expect(received.map((record) => record.fact)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'origin', phase: 'unknown' }),
        expect.objectContaining({
          kind: 'coverage',
          coverage: 'unavailable',
          reason: 'collector-failed',
        }),
      ])
    );
  });

  it('spends supplied interrupt work time before its reserved escalation tail', async () => {
    const f = timelineFixture('new');
    const signals: string[] = [];
    f.child.kill = (signal) => {
      signals.push(String(signal));
      return true;
    };
    const originalModule = failingModule('prompt');
    const client = originalModule.OpenCode.make({ baseUrl: 'http://127.0.0.1:9' });
    let prompted = false;
    client.session.prompt = async () => {
      prompted = true;
      return { id: 'user-1' };
    };
    // A live admitted prompt remains readable while interruption proof is withheld.
    client.message.list = async () =>
      ({ cursor: {}, data: prompted ? [{ id: 'user-1', type: 'user' }] : [] }) as never;
    client.session.get = async () => ({
      id: 'sess-1',
      time: { idle: 0 },
      model: { id: 'prompt-model', providerID: OPENCODE_PROVIDER_ID },
    });
    client.session.interrupt = async () => ({ interrupted: true });
    originalModule.OpenCode.make = () => client;
    const adapter = createOpenCodeAdapter({
      loadClient: async () => originalModule,
      resolveBinary: () => '/unused',
      spawnServer: () => f.child,
    });
    const session = await adapter.openSession(openInput(f.layout, f.creds));
    sessions.push(session);
    const turn = await session.startTurn(turnInput(f.layout, f.creds, 'hang', 'prompt-model'));
    const deadline = new LifecycleDeadline(120, 100);
    const started = performance.now();
    try {
      await expect(turn.interrupt(deadline)).rejects.toThrow(/interruption proof/);
      expect(performance.now() - started).toBeLessThan(500);
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
      await expect(turn.settled).rejects.toThrow(/interruption proof/);
    } finally {
      Object.assign(f.child, { exitCode: 1 });
      f.child.emit('exit', 1, null);
      f.child.emit('close', 1, null);
    }
  }, 15_000);

  it.each(['new', 'empty'] as const)(
    'counts only this Turn native messages with retained history and %s collection',
    async (second) => {
      const f = timelineFixture(second);
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      const first = new TurnTimeline();
      expect(
        (
          await (
            await session.startTurn({
              ...turnInput(f.layout, f.creds, 'first', 'prompt-model'),
              recordLifecycleFact: first.record,
            })
          ).settled
        ).status
      ).toBe('completed');
      const later = new TurnTimeline();
      expect(
        (
          await (
            await session.startTurn({
              ...turnInput(f.layout, f.creds, 'second', 'prompt-model'),
              recordLifecycleFact: later.record,
            })
          ).settled
        ).status
      ).toBe('failed');
      const snapshot = JSON.parse(later.seal());
      const events = snapshot.entries.filter(
        (entry: { label: string }) =>
          entry.label === 'native_first' || entry.label === 'native_last'
      );
      if (second === 'new')
        expect(events).toEqual([
          expect.objectContaining({ label: 'native_first' }),
          expect.objectContaining({ label: 'native_last', count: 3 }),
        ]);
      else expect(events).toEqual([]);
    }
  );

  it.each(['completed', 'failed'] as const)(
    'contains native exit recorder faults after a %s Turn',
    async (status) => {
      const f = timelineFixture(status === 'failed' ? 'failed' : 'new');
      const session = await f.adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      const recordLifecycleFact = vi.fn((fact: { label: string }) => {
        if (fact.label === 'host_exit') throw new Error('exit recorder fault');
      });
      const turn = await session.startTurn({
        ...turnInput(f.layout, f.creds, 'first', 'prompt-model'),
        recordLifecycleFact,
      });
      expect((await turn.settled).status).toBe(status);
      Object.assign(f.child, { exitCode: 17 });
      expect(() => f.child.emit('exit', 17, null)).not.toThrow();
      expect(session.childState()).toBe('absent');
      await session.exited;
      expect(recordLifecycleFact).toHaveBeenCalledWith({
        label: 'host_exit',
        code: 17,
        signal: null,
      });
    }
  );

  it('bounds diagnostics to 16 KiB and redacts both loopback credentials', () => {
    const secret = 'c'.repeat(43);
    const diagnostic = boundOpenCodeDiagnostic(`${secret}${'x'.repeat(20_000)}`, [secret]);
    expect(diagnostic.startsWith('[redacted]')).toBe(true);
    expect(diagnostic.includes(secret)).toBe(false);
    expect(diagnostic.length).toBe(16 * 1024);
  });

  it.each(['UND_ERR_SOCKET', 'ECONNREFUSED'])(
    'preserves transport cause code %s without credentials or secret URLs',
    async (code) => {
      const { ClientError } = await import('@opencode/client');
      const creds = loopback('transport-cause', 'http://127.0.0.1:9');
      const root = Object.assign(
        new Error(
          `other side closed ${creds.capabilityCredential} https://FAKE_user:FAKE_password@example.test/private?token=unknown-secret#fragment`
        ),
        { code }
      );
      // A cyclic vendor cause must not hang error reporting or duplicate socket metadata.
      root.cause = root;
      const transport = new ClientError('Transport', {
        cause: new TypeError('fetch failed', { cause: root }),
      });
      const module = failingModule('create');
      const client = module.OpenCode.make({ baseUrl: 'http://127.0.0.1:9' });
      client.session.create = async () => {
        throw transport;
      };
      module.OpenCode.make = () => client;
      const child = stubbornChild([]);
      child.kill = () => {
        child.emit('exit', null, 'SIGTERM');
        child.emit('close', null, 'SIGTERM');
        return true;
      };
      const adapter = createOpenCodeAdapter({
        loadClient: async () => module,
        resolveBinary: () => '/unused',
        spawnServer: () => child,
      });
      const failure = await adapter
        .openSession(openInput(makeRoots(), creds))
        .catch((error: Error) => error);
      expect(failure).toBeInstanceOf(Error);
      if (!(failure instanceof Error)) return;
      expect(failure.message).toContain('Transport: fetch failed');
      expect(failure.message).toContain(`${code}: other side closed`);
      expect(failure.message.match(new RegExp(code, 'g'))).toHaveLength(1);
      for (const secret of [creds.capabilityCredential, 'password', 'unknown-secret', 'fragment']) {
        expect(failure.message).not.toContain(secret);
      }
      expect(Buffer.byteLength(failure.message)).toBeLessThanOrEqual(16 * 1024);
      const bounded = boundOpenCodeDiagnostic(`${failure.message}${'é'.repeat(20_000)}`, []);
      expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(16 * 1024);
      expect(bounded).toContain(`${code}: other side closed`);
      expect(bounded).not.toContain('\uFFFD');
    }
  );

  it('registers the production adapter and resolves only the pinned CLI', () => {
    expect(WORKER_ADAPTERS.opencode?.openSession).toBe(opencodeAdapter.openSession);
    expect(WORKER_ADAPTERS.opencode?.stop).toEqual({ kind: 'best-effort' });
    expect(OPENCODE_PROVIDER_ID).toBe('openkit-worker-inference');
    expect(OPENCODE_PROVIDER_ID.includes('/')).toBe(false);
    expect(OPENCODE_LISTS_TOOLS_AT_TURN_START).toBe(false);
    expect(OPENCODE_PERMISSION_REPLY).toBe('once');
    const decoy = mkdtempSync(join(tmpdir(), 'openkit-opencode-decoy-'));
    roots.push(decoy);
    const decoyBin = join(decoy, 'opencode');
    writeFileSync(decoyBin, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const previousPath = process.env.PATH;
    const previousOverride = process.env.OPENCODE_BIN;
    process.env.PATH = `${decoy}${previousPath ? `:${previousPath}` : ''}`;
    process.env.OPENCODE_BIN = decoyBin;
    try {
      const binary = resolveOpenCodeBinary();
      expect(binary).not.toBe(decoyBin);
      expect(binary.includes(`${join('@opencode', 'cli')}`)).toBe(true);
      expect(binary.endsWith(join('bin', 'opencode.exe'))).toBe(true);
      expect(existsSync(binary)).toBe(true);
    } finally {
      process.env.PATH = previousPath;
      if (previousOverride === undefined) delete process.env.OPENCODE_BIN;
      else process.env.OPENCODE_BIN = previousOverride;
    }
  });

  it('fails open closed when the client or the binary cannot be loaded', async () => {
    let loaded = false;
    const missingBinary = createOpenCodeAdapter({
      loadClient: async () => {
        loaded = true;
        throw new Error('client should not load');
      },
      resolveBinary: () => {
        throw new Error('pinned CLI missing');
      },
    });
    const input = openInput(makeRoots(), loopback('missing-binary', 'http://127.0.0.1:9'));
    await expect(missingBinary.openSession(input)).rejects.toThrow(/pinned CLI missing/);
    expect(loaded).toBe(false);

    const missingClient = createOpenCodeAdapter({
      loadClient: async () => {
        throw new Error('MODULE_NOT_FOUND');
      },
    });
    await expect(missingClient.openSession(input)).rejects.toThrow(
      /@opencode\/client@2\.3\.0[\s\S]*worker-runtimes/
    );
  });

  it('rejects an unproved stop within its bound so the Harness can fence it', async () => {
    const surfaced = surfaceUnprovedOpenCodeTurn(new Error('still live'), async () => false);
    await expect(surfaced.settled).rejects.toThrow('still live');
    await expect(surfaced.interrupt()).rejects.toThrow(/stop was not proved/);
  });

  it('resolves interrupt after an unproved stop is confirmed', async () => {
    const surfaced = surfaceUnprovedOpenCodeTurn(new Error('stopped later'), async () => true);
    await expect(surfaced.interrupt()).resolves.toBeUndefined();
  });

  it('caps listen by a caller-held open deadline including earlier preparation', async () => {
    const child = stubbornChild([]);
    child.stdout?.removeAllListeners('newListener');
    child.kill = () => {
      Object.assign(child, { exitCode: 0 });
      child.stdout?.emit('end');
      child.stderr?.emit('end');
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      return true;
    };
    const deadline = new LifecycleDeadline(250, 40);
    const started = performance.now();
    await delay(50);
    const adapter = createOpenCodeAdapter({
      openDeadline: deadline,
      loadClient: async () => {
        await delay(40);
        return failingModule('prompt');
      },
      resolveBinary: () => '/unused',
      spawnServer: () => child,
    });
    await expect(
      adapter.openSession(openInput(makeRoots(), loopback('held-open', 'http://127.0.0.1:9')))
    ).rejects.toThrow(/did not listen/);
    expect(performance.now() - started).toBeLessThan(750);
    expect(child.exitCode).toBe(0);
  }, 15_000);

  it('admits listen slower than eight seconds inside the shared open budget', async () => {
    const child = stubbornChild([]);
    child.stdout?.removeAllListeners('newListener');
    child.kill = () => {
      Object.assign(child, { exitCode: 0 });
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      return true;
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let spawned!: () => void;
    const spawnEntered = new Promise<void>((resolve) => {
      spawned = resolve;
    });
    const adapter = createOpenCodeAdapter({
      loadClient: async () => failingModule('prompt'),
      resolveBinary: () => '/unused',
      spawnServer: () => {
        spawned();
        setTimeout(
          () => child.stdout?.emit('data', Buffer.from('server listening on http://127.0.0.1:9\n')),
          8_250
        );
        return child;
      },
    });
    try {
      const opening = adapter.openSession(
        openInput(makeRoots(), loopback('slow-open', 'http://127.0.0.1:9'))
      );
      await spawnEntered;
      await vi.advanceTimersByTimeAsync(8_250);
      const session = await opening;
      sessions.push(session);
      expect(session.childState()).toBe('running');
      expect(await session.nativeHandle()).toEqual({ state: 'pending' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an idle binding usable after its completed open deadline expires', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const f = timelineFixture('new');
      const deadline = new LifecycleDeadline(200, 40);
      const adapter = createOpenCodeAdapter({
        openDeadline: deadline,
        loadClient: async () => ({ OpenCode: { make: () => f.client } }),
        resolveBinary: () => '/unused',
        spawnServer: () => f.child,
      });
      const session = await adapter.openSession(openInput(f.layout, f.creds));
      sessions.push(session);
      now = 250;
      expect(deadline.remainingMs()).toBe(0);
      const turn = await session.startTurn(
        turnInput(f.layout, f.creds, 'after-idle', 'prompt-model')
      );
      expect((await turn.settled).status).toBe('completed');
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects a spawn that never created a process', async () => {
    const layout = makeRoots();
    const adapter = createOpenCodeAdapter({
      resolveBinary: () => join(layout.root, 'missing-opencode'),
    });
    await expect(
      adapter.openSession(openInput(layout, loopback('enoent', 'http://127.0.0.1:9')))
    ).rejects.toThrow(/ENOENT/);
  });

  it('rejects open only after a process that exits before listen is gone', async () => {
    const layout = makeRoots();
    const pidFile = join(layout.root, 'host.pid');
    const binary = join(layout.root, 'exit-before-listen');
    writeFileSync(binary, `#!/bin/sh\necho $$ > '${pidFile}'\nexit 1\n`, { mode: 0o755 });
    const adapter = createOpenCodeAdapter({ resolveBinary: () => binary });
    await expect(
      adapter.openSession(openInput(layout, loopback('early-exit', 'http://127.0.0.1:9')))
    ).rejects.toThrow(/exited before it listened/);
    expect(processAlive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
  });

  it('does not reject open while a process that ignores stop is still live', async () => {
    const signals: string[] = [];
    const adapter = createOpenCodeAdapter({
      loadClient: async () => failingModule('create'),
      resolveBinary: () => '/unused/opencode',
      spawnServer: () => stubbornChild(signals),
      stopTimeoutMs: 15,
    });
    const session = await adapter.openSession(
      openInput(makeRoots(), loopback('unproved-open', 'http://127.0.0.1:9'))
    );
    sessions.push(session);
    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(session.childState()).toBe('unknown');
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    await expect(session.close()).rejects.toThrow(/exit was not confirmed/);
    expect(session.childState()).toBe('unknown');
  });

  it('does not reject a prompted Turn while the server ignores stop', async () => {
    const adapter = createOpenCodeAdapter({
      loadClient: async () => failingModule('prompt'),
      resolveBinary: () => '/unused/opencode',
      spawnServer: () => stubbornChild([]),
      stopTimeoutMs: 15,
    });
    const layout = makeRoots();
    const creds = loopback('unproved-turn', 'http://127.0.0.1:9');
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const turn = await session.startTurn(turnInput(layout, creds, 'prompt-user', 'prompt-model'));
    await expect(turn.settled).rejects.toThrow(/prompt acceptance is unknown/);
    expect(session.childState()).toBe('unknown');
    await expect(turn.interrupt()).rejects.toThrow(/stop was not proved/);
  });

  it('stops the real server before rejecting an open that failed after spawn', async () => {
    const layout = makeRoots();
    const launched = launchWrapper(layout);
    const adapter = createOpenCodeAdapter({
      loadClient: () => realModuleRejecting('create'),
      resolveBinary: () => launched.binary,
    });
    await expect(
      adapter.openSession(openInput(layout, loopback('live-open', 'http://127.0.0.1:9')))
    ).rejects.toThrow(/create acceptance is unknown/);
    expect(processAlive(Number(readFileSync(launched.pidFile, 'utf8')))).toBe(false);
  }, 120_000);

  it('does not notify OpenCode input acceptance when the real prompt reply is lost', async () => {
    const layout = makeRoots();
    const launched = launchWrapper(layout);
    const inference = await startSyntheticInference(() => ({ text: 'lost-reply-answer' }));
    servers.push(inference);
    const creds = loopback('live-prompt', inference.url);
    const discardReply = vi.fn((_reply: Record<string, unknown>) => {
      throw new Error('prompt acceptance is unknown');
    });
    const adapter = createOpenCodeAdapter({
      loadClient: () => transformingModule({ prompt: discardReply }),
      resolveBinary: () => launched.binary,
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const pid = Number(readFileSync(launched.pidFile, 'utf8'));
    expect(processAlive(pid)).toBe(true);
    const onInputAccepted = vi.fn();
    const attempt = await session.startTurn({
      ...turnInput(layout, creds, 'prompt-user', 'prompt-model'),
      onInputAccepted,
    });
    const failed = await attempt.settled;
    expect(failed.status).toBe('failed');
    expect(failed.diagnostics?.native).toMatch(/prompt acceptance is unknown/);
    expect(discardReply).toHaveBeenCalledTimes(1);
    expect(discardReply).toHaveBeenCalledWith(expect.objectContaining({ id: expect.any(String) }));
    expect(onInputAccepted).toHaveBeenCalledTimes(0);
    expect(session.childState()).toBe('absent');
    expect(session.nativeEvidence?.()).toMatchObject({ processExited: true });
    expect(processAlive(pid)).toBe(false);
  }, 120_000);

  it('stops a live server when session inspection loses terminal evidence', async () => {
    const layout = makeRoots();
    const launched = launchWrapper(layout);
    const inference = await startSyntheticInference((request) => scripted(request));
    servers.push(inference);
    const creds = loopback('lost-wait', inference.url);
    const adapter = createOpenCodeAdapter({
      loadClient: () => realModuleRejecting('get'),
      resolveBinary: () => launched.binary,
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const pid = Number(readFileSync(launched.pidFile, 'utf8'));
    const turn = await session.startTurn(turnInput(layout, creds, 'alpha-user', 'exact-model'));
    const result = await turn.settled;
    expect(result.status).toBe('failed');
    expect(processAlive(pid)).toBe(false);
    expect(session.childState()).toBe('absent');
  }, 120_000);

  it('bounds a hung resume inspection and proves server exit before refusal', async () => {
    const layout = makeRoots();
    const launched = launchWrapper(layout);
    const creds = loopback('hung-resume', 'http://127.0.0.1:9');
    const seed = await opencodeAdapter.openSession(openInput(layout, creds));
    sessions.push(seed);
    const handle = await seed.nativeHandle();
    expect(handle.state).toBe('ready');
    if (handle.state !== 'ready') throw new Error('Fixture session has no retained handle.');
    await seed.close();
    const adapter = createOpenCodeAdapter({
      loadClient: () => realModuleRejecting('get-hang'),
      resolveBinary: () => launched.binary,
      rpcTimeoutMs: 30,
    });
    await expect(
      adapter.openSession(openInput(makeRootsFor(layout.stateRoot), creds, handle.reference))
    ).rejects.toThrow(/timed out|did not prove/);
    expect(processAlive(Number(readFileSync(launched.pidFile, 'utf8')))).toBe(false);
  }, 120_000);

  it('poisons duplicated terminal evidence and stops the real server', async () => {
    const layout = makeRoots();
    const launched = launchWrapper(layout);
    const inference = await startSyntheticInference((request) => scripted(request));
    servers.push(inference);
    const creds = loopback('duplicate-terminal', inference.url);
    const adapter = createOpenCodeAdapter({
      loadClient: () => realModuleRejecting('duplicate-terminal'),
      resolveBinary: () => launched.binary,
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const turn = await session.startTurn(turnInput(layout, creds, 'alpha-user', 'exact-model'));
    const result = await turn.settled;
    expect(result.status).toBe('failed');
    expect(processAlive(Number(readFileSync(launched.pidFile, 'utf8')))).toBe(false);
    expect(result.nativeEvidence).toMatchObject({ nativeTerminal: false, processExited: true });
  }, 120_000);

  it('bounds post-close stream drain and shares its rejected close promise', async () => {
    const child = stubbornChild([]);
    child.kill = () => {
      child.emit('exit', null, 'SIGTERM');
      return true;
    };
    const adapter = createOpenCodeAdapter({
      loadClient: async () => absentRowModule(),
      resolveBinary: () => '/unused/opencode',
      spawnServer: () => child,
    });
    const session = await adapter.openSession(
      openInput(makeRoots(), loopback('close-stream', 'http://127.0.0.1:9'))
    );
    sessions.push(session);
    const first = session.close();
    expect(session.close()).toBe(first);
    await expect(first).rejects.toThrow(/post-close/);
    expect(session.nativeEvidence?.()).toMatchObject({ processExited: true });
    expect(session.childState()).toBe('absent');
  });

  it('refuses a connected MCP supply when its native registry reload proof is lost', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference((request) => scripted(request));
    const capability = await startSyntheticCapability();
    servers.push(inference, capability);
    const creds = loopback('lost-registry', inference.url, capability.url);
    // Use the owner's eight-second RPC bound so catalog reload and move precede registry proof.
    const adapter = createOpenCodeAdapter({
      spawnServer(binary, args, options) {
        const pluginPath = join(layout.controlRoot, 'plugin', 'index.js');
        const plugin = readFileSync(pluginPath, 'utf8');
        // Preserve initialization proof but lose subsequent native reload notifications.
        writeFileSync(
          pluginPath,
          plugin.replace(
            "writeFileSync(join(root, 'tools-' + key),",
            "try { readFileSync(join(root, 'tools-' + key)); return; } catch {} writeFileSync(join(root, 'tools-' + key),"
          )
        );
        return spawn(binary, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
      },
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    await expect(
      session.startTurn(
        turnInput(layout, creds, 'mcp-alpha-user', 'model', acceptedRoute(creds, 'model'), [
          'alpha',
        ])
      )
    ).rejects.toThrow(/tool registry did not reload/);
    expect(authenticated(capability, 'alpha', creds.capabilityCredential)).toBe(true);
    expect(inference.requests).toHaveLength(0);
    expect(session.childState()).toBe('absent');
  }, 120_000);

  it('poisons distinct-id contradictory assistant finals correlated to the Turn', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference((request) => scripted(request));
    servers.push(inference);
    const creds = loopback('distinct-finals', inference.url);
    const adapter = createOpenCodeAdapter({
      loadClient: () =>
        transformingModule({
          messages: (response) => {
            const terminal = response.data.find(
              (row) => row.type === 'assistant' && row.finish === 'stop'
            );
            return terminal
              ? {
                  ...response,
                  data: [
                    {
                      ...terminal,
                      id: 'msg_conflicting-final',
                      content: [{ type: 'text', text: 'contradiction' }],
                    },
                    ...response.data,
                  ],
                }
              : response;
          },
        }),
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const result = await (await session.startTurn(turnInput(layout, creds, 'alpha-user', 'model')))
      .settled;
    expect(result.status).toBe('failed');
    expect(result.assistantText).toBeNull();
    expect(session.childState()).toBe('absent');
  }, 120_000);

  for (const [label, change] of [
    ['unknown outcome', { outcome: 'new-native-status' }],
    ['null time', { time: null }],
    ['missing time', { time: undefined }],
    ['NaN idle', { time: { idle: Number.NaN } }],
    ['infinite idle', { time: { idle: Number.POSITIVE_INFINITY } }],
    ['negative idle', { time: { idle: -1 } }],
    ['string idle', { time: { idle: 'idle' } }],
    ['wrong identity', { id: 'ses_wrong' }],
  ] as const) {
    it(`fails closed on inspection and settlement with ${label}`, async () => {
      const layout = makeRoots();
      const inference = await startSyntheticInference((request) => scripted(request));
      servers.push(inference);
      const creds = loopback(label, inference.url);
      let corrupt = false;
      const adapter = createOpenCodeAdapter({
        loadClient: () =>
          transformingModule({
            sessionGet: (info) => (corrupt ? { ...info, ...change } : info),
            prompt: (info) => {
              corrupt = true;
              return info;
            },
          }),
      });
      const session = await adapter.openSession(openInput(layout, creds));
      sessions.push(session);
      expect((await session.nativeHandle()).state).toBe('ready');
      corrupt = true;
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
      corrupt = false;
      const result = await (
        await session.startTurn(turnInput(layout, creds, 'alpha-user', 'model'))
      ).settled;
      expect(result.status).toBe('failed');
      expect(session.childState()).toBe('absent');
    }, 120_000);
  }

  for (const nativeStatus of ['future-status', undefined, null, { status: 'connected' }, 7]) {
    it(`refuses malformed MCP status ${JSON.stringify(nativeStatus)} before a prompt`, async () => {
      const layout = makeRoots();
      const creds = loopback('mcp-status', 'http://127.0.0.1:9');
      const calls: string[] = [];
      const adapter = createOpenCodeAdapter({
        loadClient: () =>
          transformingModule({
            calls,
            mcpList: (response) => ({
              ...response,
              data: [{ name: 'alpha', status: { status: nativeStatus } }],
            }),
          }),
      });
      const session = await adapter.openSession(openInput(layout, creds));
      sessions.push(session);
      const failure = await session
        .startTurn(turnInput(layout, creds, 'alpha-user', 'model'))
        .catch((error: Error) => error);
      expect(calls).not.toContain('mcp.remove');
      expect(calls).not.toContain('session.prompt');
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/MCP.*status/);
      expect(session.childState()).toBe('absent');
    }, 120_000);
  }

  for (const label of [
    'unknown message type',
    'missing admitted prompt',
    'assistant error on success',
    'unknown idle outcome',
  ]) {
    it(`fails settlement closed with ${label}`, async () => {
      const layout = makeRoots();
      const inference = await startSyntheticInference((request) => scripted(request));
      servers.push(inference);
      const creds = loopback(label, inference.url);
      const adapter = createOpenCodeAdapter({
        loadClient: () =>
          transformingModule({
            messages: (response) => ({
              ...response,
              data: response.data.flatMap((row) => {
                if (label === 'missing admitted prompt' && row.type === 'user') return [];
                if (label === 'unknown message type' && row.type === 'assistant')
                  return [{ ...row, type: 'future' }];
                if (label === 'assistant error on success' && row.type === 'assistant')
                  return [
                    {
                      ...row,
                      error: { type: 'ProviderError', message: creds.capabilityCredential },
                    },
                  ];
                if (
                  label === 'unknown idle outcome' &&
                  row.type === 'idle' &&
                  response.data.some((entry) => entry.type === 'assistant')
                )
                  return [{ ...row, outcome: 'future' }];
                return [row];
              }),
            }),
          }),
      });
      const session = await adapter.openSession(openInput(layout, creds));
      sessions.push(session);
      const result = await (
        await session.startTurn(turnInput(layout, creds, 'alpha-user', 'model'))
      ).settled;
      expect(result.status).toBe('failed');
      expect(session.childState()).toBe('absent');
      expect(JSON.stringify(result)).not.toContain(creds.capabilityCredential);
    }, 120_000);
  }

  it('stops before refusing a prompt admission whose native identity is missing', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference((request) => scripted(request));
    servers.push(inference);
    const creds = loopback('prompt-id', inference.url);
    const adapter = createOpenCodeAdapter({
      loadClient: () =>
        transformingModule({
          prompt: (info) => ({ ...info, id: undefined }),
        }),
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const attempt = await session.startTurn(turnInput(layout, creds, 'alpha-user', 'model'));
    const failed = await attempt.settled;
    expect(failed.status).toBe('failed');
    expect(failed.diagnostics?.native).toMatch(/admission.*identity/);
    expect(session.childState()).toBe('absent');
  }, 120_000);

  it('never reports ready when the real server exits during inspection', async () => {
    const layout = makeRoots();
    const creds = loopback('inspection-exit', 'http://127.0.0.1:9');
    let child: ChildProcess | undefined;
    let killDuringInspection = false;
    const adapter = createOpenCodeAdapter({
      spawnServer(binary, args, options) {
        child = spawn(binary, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
        return child;
      },
      loadClient: () =>
        transformingModule({
          sessionGet: async (info) => {
            if (killDuringInspection && child) {
              const exit = new Promise<void>((resolve) => child?.once('exit', () => resolve()));
              child.kill('SIGKILL');
              await exit;
            }
            return info;
          },
        }),
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    expect((await session.nativeHandle()).state).toBe('ready');
    killDuringInspection = true;
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    expect(session.childState()).toBe('absent');
  }, 120_000);

  it('ignores unknown additive inspection and message members', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference((request) => scripted(request));
    servers.push(inference);
    const creds = loopback('additive', inference.url);
    const adapter = createOpenCodeAdapter({
      loadClient: () =>
        transformingModule({
          sessionGet: (info) => ({ ...info, extension: { outcome: 'future' } }),
          messages: (response) => ({
            ...response,
            extension: 'future',
            data: response.data.map((row) => ({ ...row, extension: 'future' })),
          }),
        }),
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    expect((await session.nativeHandle()).state).toBe('ready');
    await complete(session, turnInput(layout, creds, 'alpha-user', 'model'));
  }, 120_000);

  it('redacts and byte-bounds native loader failures and unproved settlement errors', async () => {
    const layout = makeRoots();
    const creds = loopback('native-errors', 'http://127.0.0.1:9');
    const detail = creds.capabilityCredential + 'é'.repeat(20_000);
    const adapter = createOpenCodeAdapter({
      loadClient: async () => {
        throw new Error(detail);
      },
    });
    const error = await adapter
      .openSession(openInput(layout, creds))
      .catch((cause: Error) => cause);
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) return;
    expect(error.message).not.toContain(creds.capabilityCredential);
    expect(Buffer.byteLength(error.message)).toBeLessThanOrEqual(16 * 1024);
    const missingBinary = createOpenCodeAdapter({
      resolveBinary: () => {
        throw new Error(detail);
      },
    });
    const binaryError = await missingBinary
      .openSession(openInput(layout, creds))
      .catch((cause: Error) => cause);
    expect(binaryError).toBeInstanceOf(Error);
    if (!(binaryError instanceof Error)) return;
    expect(binaryError.message).not.toContain(creds.capabilityCredential);
    expect(Buffer.byteLength(binaryError.message)).toBeLessThanOrEqual(16 * 1024);
    const fake = failingModule('create');
    const sessionId = 'sess-1';
    const native = fake.OpenCode.make({ baseUrl: 'http://127.0.0.1:9' });
    native.model.list = async () =>
      ({ data: [{ id: 'model', providerID: OPENCODE_PROVIDER_ID, enabled: true }] }) as never;
    native.session.create = async () => ({ id: sessionId }) as never;
    native.session.prompt = async () => ({ id: 'user-1' }) as never;
    native.session.get = async () => {
      throw new Error(detail);
    };
    const stubborn = createOpenCodeAdapter({
      loadClient: async () => fake,
      resolveBinary: () => '/unused',
      spawnServer: () => stubbornChild([]),
      // This peer ignores both signals; the short window exercises unproved settlement.
      stopTimeoutMs: 10,
    });
    // Reuse the same admitted stand-in client for the settlement-error boundary.
    fake.OpenCode.make = () => native;
    const session = await stubborn.openSession(openInput(layout, creds));
    sessions.push(session);
    const turn = await session.startTurn(turnInput(layout, creds, 'alpha-user', 'model'));
    const failure = await turn.settled.catch((cause: Error) => cause);
    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) return;
    expect(failure.message).not.toContain(creds.capabilityCredential);
    expect(Buffer.byteLength(failure.message)).toBeLessThanOrEqual(16 * 1024);
  });

  it('decodes every stdout split of a multibyte character before diagnostics', async () => {
    const bytes = Buffer.from('é', 'utf8');
    for (let split = 1; split < bytes.length; split += 1) {
      const child = stubbornChild([]);
      child.kill = () => {
        child.emit('exit', null, 'SIGTERM');
        return true;
      };
      const adapter = createOpenCodeAdapter({
        loadClient: async () => failingModule('create'),
        resolveBinary: () => '/unused/opencode',
        spawnServer: () => {
          setTimeout(() => {
            child.stdout?.emit('data', bytes.subarray(0, split));
            child.stdout?.emit('data', bytes.subarray(split));
          }, 0);
          return child;
        },
      });
      await expect(
        adapter.openSession(openInput(makeRoots(), loopback('utf8', 'http://127.0.0.1:9')))
      ).rejects.toThrow('é');
    }
  });

  it('rejects equal loopback credentials before starting a server', async () => {
    const rootsForOpen = makeRoots();
    const shared = credential('same');
    await expect(
      opencodeAdapter.openSession(
        openInput(rootsForOpen, {
          capabilityBaseUrl: 'http://127.0.0.1:9',
          capabilityCredential: shared,
          inferenceBaseUrl: 'http://127.0.0.1:9/inference/v1',
          inferenceCredential: shared,
        })
      )
    ).rejects.toThrow(/two distinct loopback credentials/);
  });

  it('admits one conversation, rejects a direct route, and preserves the home at close', async () => {
    const inference = await startSyntheticInference((request) => scripted(request));
    servers.push(inference);
    const layout = plantAmbient(makeRoots());
    const creds = loopback('admit', inference.url);
    const session = await opencodeAdapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const opened = await session.nativeHandle();
    expect(opened.state).toBe('ready');
    if (opened.state !== 'ready') return;
    const reference = Buffer.from(opened.reference);
    expect(reference.toString('utf8').startsWith('v1:')).toBe(true);

    const before = inference.requests.length;
    await expect(
      session.startTurn(turnInput(layout, creds, 'direct-user', 'direct-model', directRoute()))
    ).rejects.toThrow(/rejected the selected route/);
    await expect(
      session.startTurn(
        turnInput(layout, creds, 'env-user', 'env-model', {
          ...acceptedRoute(creds, 'env-model'),
          credentialVisibility: 'environment',
        })
      )
    ).rejects.toThrow(/rejected the selected route/);
    await expect(
      session.startTurn(turnInput(layout, creds, creds.inferenceCredential, 'secret-model'))
    ).rejects.toThrow(/loopback credential/);
    expect(inference.requests.length).toBe(before);
    expect(session.childState()).toBe('running');

    const alpha = await complete(
      session,
      turnInput(layout, creds, 'alpha-user', 'org/exact-model-a')
    );
    expect(alpha.assistantText).toBe('alpha-answer');
    const alphaRequest = primary(inference, 'alpha-user');
    expect(alphaRequest.body.model).toBe('org/exact-model-a');
    expect(alphaRequest.headers.authorization).toBe(`Bearer ${creds.inferenceCredential}`);
    expect(alphaRequest.path.includes('chat/completions')).toBe(true);
    expect(JSON.stringify(alphaRequest.body).includes('openkitUnknown')).toBe(false);

    const beta = await complete(
      session,
      turnInput(layout, creds, 'beta-user', 'org/exact-model-b')
    );
    expect(beta.assistantText).toBe('beta-answer');
    const betaRequest = primary(inference, 'beta-user');
    expect(betaRequest.body.model).toBe('org/exact-model-b');
    expect(requestTexts(betaRequest).some((text) => text.includes('alpha-user'))).toBe(true);
    const again = await session.nativeHandle();
    expect(again.state).toBe('ready');
    if (again.state === 'ready') {
      expect(Buffer.from(again.reference).equals(reference)).toBe(true);
    }

    expect(filesContaining(layout.stateRoot, creds.inferenceCredential)).toEqual([]);
    expect(filesContaining(layout.stateRoot, creds.capabilityCredential)).toEqual([]);
    expect(
      filesContaining(layout.controlRoot, creds.inferenceCredential, (path) =>
        path.endsWith(`${join('loopback', 'inference-bearer')}`)
      )
    ).toEqual([]);
    expect(statSync(join(layout.controlRoot, 'loopback', 'inference-bearer')).mode & 0o777).toBe(
      0o600
    );
    for (const marker of AMBIENT_MARKERS) {
      expect(filesContaining(layout.stateRoot, marker, isPlant)).toEqual([]);
      expect(JSON.stringify(inference.requests).includes(marker)).toBe(false);
    }
    expect(existsSync(join(layout.stateRoot, 'xdg', 'opencode'))).toBe(true);

    const mysteryLayout = makeRoots();
    // Corrupt collected terminal evidence after native completion so auxiliary inference request order cannot choose its failure path.
    const mysteryAdapter = createOpenCodeAdapter({
      loadClient: () =>
        transformingModule({
          messages: (response) => ({
            ...response,
            data: response.data.map((row) =>
              row.type === 'assistant' ? { ...row, finish: 'mystery' } : row
            ),
          }),
        }),
    });
    const mystery = await mysteryAdapter.openSession(openInput(mysteryLayout, creds));
    sessions.push(mystery);
    const unknown = await mystery.startTurn(
      turnInput(mysteryLayout, creds, 'mystery-user', 'org/exact-model-a')
    );
    const unknownOutcome = await Promise.race([
      unknown.settled.then((result) => ({ kind: 'settled' as const, result })),
      delay(20_000).then(() => ({ kind: 'timeout' as const })),
    ]);
    if (unknownOutcome.kind !== 'settled') {
      const logPath = join(mysteryLayout.stateRoot, 'xdg', 'opencode', 'log', 'opencode.log');
      const tail = existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-1500) : 'missing-log';
      expect(unknownOutcome.kind, tail).toBe('settled');
      return;
    }
    const unknownResult = unknownOutcome.result;
    expect(unknownResult.status, unknownResult.diagnostics?.native ?? '').toBe('failed');
    expect(unknownResult.assistantText).toBeNull();
    expect(unknownResult.diagnostics?.native).toBe('OpenCode assistant finish is unknown.');
    expect(mystery.childState()).toBe('absent');
    await expect(mystery.close()).rejects.toThrow(/drain or persistence flush was not proved/);

    const leaked = await session.startTurn(
      turnInput(layout, creds, 'secret-echo', 'org/exact-model-a')
    );
    const leakedResult = await leaked.settled;
    expect(leakedResult.status).toBe('failed');
    expect(leakedResult.assistantText).toBeNull();
    expect(JSON.stringify(leakedResult.diagnostics ?? {}).includes(creds.inferenceCredential)).toBe(
      false
    );

    const hung = await session.startTurn(
      turnInput(layout, creds, 'hang-user', 'org/exact-model-a')
    );
    await delay(300);
    expect(session.childState()).toBe('running');
    const interruptOutcome = await Promise.race([
      hung.interrupt().then(async () => ({
        kind: 'done' as const,
        status: (await hung.settled).status,
      })),
      delay(8_000).then(() => ({ kind: 'timeout' as const, status: 'pending' })),
    ]);
    expect(
      interruptOutcome,
      `aborted=${inference.aborted} requests=${inference.requests.length}`
    ).toEqual({ kind: 'done', status: 'interrupted' });
    expect((await hung.settled).assistantText).toBeNull();
    expect(session.childState()).toBe('running');
    const recovered = await complete(
      session,
      turnInput(layout, creds, 'after-interrupt', 'org/exact-model-a')
    );
    expect(recovered.assistantText).toBe('after-answer');

    writeFileSync(join(layout.stateRoot, 'home', 'retained.txt'), 'kept');
    const dying = await session.startTurn(
      turnInput(layout, creds, 'hang-close', 'org/exact-model-a')
    );
    const firstClose = session.close();
    expect(session.close()).toBe(firstClose);
    await expect(firstClose).rejects.toThrow(/drain or persistence flush was not proved/);
    expect((await dying.settled).status).toBe('failed');
    expect(session.childState()).toBe('absent');
    expect(session.nativeEvidence?.()).toMatchObject({ processExited: true });
    expect(readFileSync(join(layout.stateRoot, 'home', 'retained.txt'), 'utf8')).toBe('kept');
    expect(existsSync(layout.controlRoot)).toBe(true);
  }, 180_000);

  it('keeps MCP bearers on their own servers and resumes a changed supply on a successor', async () => {
    const inference = await startSyntheticInference((request) => scripted(request));
    const capability = await startSyntheticCapability();
    servers.push(inference, capability);
    const first = makeRoots();
    const creds = loopback('mcp-a', inference.url, capability.url);
    const session = await opencodeAdapter.openSession(openInput(first, creds));
    sessions.push(session);
    const opened = await session.nativeHandle();
    expect(opened.state).toBe('ready');
    if (opened.state !== 'ready') return;
    const reference = Buffer.from(opened.reference);
    await complete(
      session,
      turnInput(first, creds, 'mcp-alpha-user', 'mcp-model', acceptedRoute(creds, 'mcp-model'), [
        'alpha',
      ])
    );
    const alphaRequest = primary(inference, 'mcp-alpha-user');
    expect(requestTexts(alphaRequest).join(' ')).toContain('echo-alpha');
    expect(authenticated(capability, 'alpha', creds.capabilityCredential)).toBe(true);
    expect(authenticated(capability, 'beta', creds.capabilityCredential)).toBe(false);
    // Worker MCP adoption requires accepted modern tool traffic, not only an auto-negotiation probe.
    const modernAlpha = capability.protocolHits.filter(
      (hit) => hit.serverId === 'alpha' && hit.method === 'tools/list'
    );
    expect(modernAlpha.length).toBeGreaterThan(0);
    for (const hit of modernAlpha) {
      expect(hit.protocolHeaders['mcp-protocol-version']).toBe('2026-07-28');
      expect(hit.protocolHeaders['mcp-method']).toBe('tools/list');
      expect(hit.params).toMatchObject({
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
      });
    }

    const hits = inference.requests.length;
    const listed = capability.hits.length;
    await expect(
      session.startTurn(
        turnInput(first, creds, 'mcp-switch-user', 'mcp-model', acceptedRoute(creds, 'mcp-model'), [
          'beta',
        ])
      )
    ).rejects.toThrow(/does not re-list/);
    expect(inference.requests.length).toBe(hits);
    expect(capability.hits.length).toBe(listed);
    expect(session.childState()).toBe('running');
    const elsewhere = join(first.work, 'elsewhere');
    mkdirSync(elsewhere);
    await expect(
      session.startTurn({
        ...turnInput(first, creds, 'mcp-dir-user', 'mcp-model', acceptedRoute(creds, 'mcp-model'), [
          'alpha',
        ]),
        workingDirectory: elsewhere,
      })
    ).rejects.toThrow(/does not re-list/);
    expect(inference.requests.length).toBe(hits);
    expect(capability.hits.length).toBe(listed);
    expect(session.childState()).toBe('running');
    await session.close();

    const successor = makeRoots();
    successor.stateRoot = first.stateRoot;
    const nextCreds = loopback('mcp-b', inference.url, capability.url);
    const resumed = await opencodeAdapter.openSession(
      openInput(successor, nextCreds, new Uint8Array(reference))
    );
    sessions.push(resumed);
    const proved = await resumed.nativeHandle();
    expect(proved.state).toBe('ready');
    if (proved.state === 'ready') {
      expect(Buffer.from(proved.reference).equals(reference)).toBe(true);
    }
    const idleHits = capability.hits.length;
    await resumed.nativeHandle();
    await delay(100);
    expect(capability.hits.length).toBe(idleHits);
    await complete(
      resumed,
      turnInput(
        successor,
        nextCreds,
        'mcp-beta-user',
        'mcp-model',
        acceptedRoute(nextCreds, 'mcp-model'),
        ['beta']
      )
    );
    const betaRequests = inference.requests.filter((request) =>
      requestTexts(request).some((text) => text.includes('mcp-beta-user'))
    );
    const betaBodies = betaRequests.map((request) => JSON.stringify(request.body));
    expect(betaBodies.some((body) => body.includes('mcp-alpha-user'))).toBe(true);
    expect(betaBodies.some((body) => body.includes('echo-beta'))).toBe(true);
    expect(authenticated(capability, 'beta', nextCreds.capabilityCredential)).toBe(true);
    const modernBeta = capability.protocolHits.filter(
      (hit) => hit.serverId === 'beta' && hit.method === 'tools/list'
    );
    expect(modernBeta.length).toBeGreaterThan(0);
    for (const hit of modernBeta) {
      expect(hit.protocolHeaders['mcp-protocol-version']).toBe('2026-07-28');
      expect(hit.protocolHeaders['mcp-method']).toBe('tools/list');
      expect(hit.params).toMatchObject({
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
      });
    }

    expect(authenticated(capability, 'alpha', nextCreds.capabilityCredential)).toBe(false);
    expect(authenticated(capability, 'beta', creds.capabilityCredential)).toBe(false);
    expect(filesContaining(successor.stateRoot, nextCreds.capabilityCredential)).toEqual([]);
    expect(filesContaining(successor.stateRoot, nextCreds.inferenceCredential)).toEqual([]);
    await resumed.close();

    const corrupt = await opencodeAdapter.openSession(
      openInput(makeRootsFor(first.stateRoot), creds, Buffer.from('not-a-handle'))
    );
    sessions.push(corrupt);
    expect((await corrupt.nativeHandle()).state).toBe('unknown');
    await expect(
      corrupt.startTurn(turnInput(first, creds, 'corrupt-user', 'mcp-model'))
    ).rejects.toThrow(/did not prove/);
    expect(primaryOrNull(inference, 'corrupt-user')).toBeNull();
    await corrupt.close();

    const missing = await opencodeAdapter.openSession(
      openInput(makeRootsFor(first.stateRoot), creds, Buffer.from('v1:missing-session-id'))
    );
    sessions.push(missing);
    expect((await missing.nativeHandle()).state).toBe('unknown');
    await expect(
      missing.startTurn(turnInput(first, creds, 'missing-user', 'mcp-model'))
    ).rejects.toThrow(/did not prove/);
    expect(primaryOrNull(inference, 'missing-user')).toBeNull();
  }, 180_000);

  it('interrupts a running native shell tool and leaves the session up', async () => {
    let toolCalls = 0;
    const inference = await startSyntheticInference((request) => {
      const text = requestTexts(request).join('\n');
      const names = toolNames(request);
      // The title request also contains the user text and advertises no tools.
      if (toolCalls === 0 && names.includes('shell') && text.includes('tool-user')) {
        toolCalls += 1;
        return { toolCall: { arguments: { command: 'sleep 20' }, name: 'shell' } };
      }
      return { text: 'tool-title' };
    });
    servers.push(inference);
    const layout = makeRoots();
    const creds = loopback('tool', inference.url);
    const session = await opencodeAdapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const turn = await session.startTurn(turnInput(layout, creds, 'tool-user', 'tool-model'));
    const early = await Promise.race([
      turn.settled.then((result) => ({ pending: false as const, result })),
      delay(4_000).then(() => ({ pending: true as const, result: null })),
    ]);
    expect(early.pending, JSON.stringify(early.result)).toBe(true);
    const stopped = await Promise.race([
      turn.interrupt().then(async () => ({
        kind: 'done' as const,
        status: (await turn.settled).status,
      })),
      delay(12_000).then(() => ({ kind: 'timeout' as const, status: 'pending' })),
    ]);
    expect(stopped, `aborted=${inference.aborted}`).toEqual({
      kind: 'done',
      status: 'interrupted',
    });
    expect(session.childState()).toBe('running');
    expect((await session.nativeHandle()).state).toBe('ready');
    const denies = join(layout.controlRoot, 'loopback', 'permission-decisions.jsonl');
    const recorded = existsSync(denies) ? readFileSync(denies, 'utf8') : '';
    expect(recorded.includes('once')).toBe(false);
    expect(recorded.includes('always')).toBe(false);
    expect(recorded.includes('allow')).toBe(false);
    const followed = await complete(session, turnInput(layout, creds, 'after-tool', 'tool-model'));
    expect(followed.assistantText).toBe('tool-title');
  }, 180_000);

  it('fails a native result above 16 MiB without returning the text', async () => {
    const inference = await startSyntheticInference((request) =>
      requestTexts(request).some((text) => text.includes('huge-user'))
        ? { text: 'x'.repeat(RESULT_LIMIT + 1) }
        : { text: 'huge-title' }
    );
    servers.push(inference);
    const layout = makeRoots();
    const creds = loopback('huge', inference.url);
    const session = await opencodeAdapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const result = await (
      await session.startTurn(turnInput(layout, creds, 'huge-user', 'huge-model'))
    ).settled;
    const detail = `${result.status} len=${result.assistantText?.length ?? 0} ${result.diagnostics?.native ?? ''}`;
    expect(result.status, detail).toBe('failed');
    expect(result.assistantText, detail).toBeNull();
    expect(result.diagnostics?.native ?? '', detail).toContain('16 MiB');
  }, 180_000);

  it('stays pending while session_v2 has no row, including after a Turn that fails first', async () => {
    const layout = makeRoots();
    const creds = loopback('pending-row', 'http://127.0.0.1:9/inference/v1');
    const adapter = createOpenCodeAdapter({ loadClient: async () => absentRowModule() });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    expect(await session.nativeHandle()).toEqual({ state: 'pending' });
    await expect(
      session.startTurn(turnInput(layout, creds, 'direct-user', 'direct-model', directRoute()))
    ).rejects.toThrow(/rejected the selected route/);
    expect(session.childState()).toBe('running');
    expect(await session.nativeHandle()).toEqual({ state: 'pending' });
    expect(sessionRowState(layout.stateRoot, 'sess-not-written')).toBe('absent');
  }, 120_000);

  it.each(['stdin', 'SIGTERM'] as const)(
    'refuses exact reopen with a suspended execution after native %s',
    async (exit) => {
      const inference = await startSyntheticInference((request) =>
        requestTexts(request).some((text) => text.includes('hold-original-model'))
          ? { hang: true as const }
          : { text: 'Fixture title.' }
      );
      servers.push(inference);
      const layout = makeRoots();
      const creds = loopback('suspended-session', inference.url);
      const children: ChildProcess[] = [];
      const adapter = createOpenCodeAdapter({
        spawnServer: (binary, args, options) => {
          const child = spawn(binary, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
          children.push(child);
          return child;
        },
      });
      const session = await adapter.openSession(openInput(layout, creds));
      sessions.push(session);
      const handle = await session.nativeHandle();
      expect(handle.state).toBe('ready');
      if (handle.state !== 'ready') throw new Error('Fixture session has no retained handle.');
      const sessionId = Buffer.from(handle.reference).toString('utf8').slice('v1:'.length);
      const active = await session.startTurn(
        turnInput(layout, creds, 'hold-original-model', 'model')
      );
      const settled = active.settled.catch(() => undefined);
      const observedOriginal = () =>
        inference.requests.some((request) =>
          requestTexts(request).some((text) => text.includes('hold-original-model'))
        );
      await vi.waitFor(() => expect(observedOriginal()).toBe(true), { timeout: 15_000 });
      const child = children[0]!;
      const exited = once(child, 'exit');
      if (exit === 'stdin') child.stdin!.end();
      else child.kill(exit);
      await nativeTestBound(exited, 20_000, 'First OpenCode process did not exit.');
      await nativeTestBound(settled, 20_000, 'Original adapter Turn did not settle.');

      const db = new DatabaseSync(join(layout.stateRoot, 'xdg', 'opencode', 'opencode.db'), {
        readOnly: true,
      });
      try {
        const claim = () =>
          db
            .prepare('SELECT time_suspended, resume_attempts FROM session_v2 WHERE id = ?')
            .get(sessionId);
        const original = claim();
        expect(original).toMatchObject({ time_suspended: expect.any(Number), resume_attempts: 0 });
        const beforeReopen = inference.requests.length;
        const reopening = adapter
          .openSession(openInput(makeRootsFor(layout.stateRoot), creds, handle.reference))
          .then((successor) => {
            sessions.push(successor);
            return successor;
          });
        await expect(reopening).rejects.toMatchObject({
          retainedSessionWork: 'suspended',
        });
        expect(children).toHaveLength(1);
        expect(claim()).toEqual(original);
        expect(inference.requests).toHaveLength(beforeReopen);
      } finally {
        db.close();
      }
    },
    120_000
  );

  it.each(nativeDatabaseNames)(
    'refuses exact reopen with only a retained native inbox entry in the $kind database',
    async ({ filename }) => {
      const layout = makeRoots();
      const launched = launchWrapper(layout);
      const inference = await startSyntheticInference(() => ({ text: 'Unexpected work.' }));
      servers.push(inference);
      const creds = loopback('queued-session', inference.url);
      const { OpenCode } = await import('@opencode/client');
      const makeClient = vi.fn((options: Parameters<typeof OpenCode.make>[0]) =>
        OpenCode.make(options)
      );
      const adapter = createOpenCodeAdapter({
        loadClient: async () => ({ OpenCode: { make: makeClient } }),
        resolveBinary: () => launched.binary,
      });
      const session = await adapter.openSession(openInput(layout, creds, null, filename));
      sessions.push(session);
      const handle = await session.nativeHandle();
      expect(handle.state).toBe('ready');
      if (handle.state !== 'ready') throw new Error('Fixture session has no retained handle.');
      const sessionId = Buffer.from(handle.reference).toString('utf8').slice('v1:'.length);
      const client = makeClient.mock.results[0]!.value;
      const queued = await client.session.prompt({
        sessionID: sessionId,
        text: 'Park this input.',
        delivery: 'queue',
        resume: false,
      });
      await session.close();
      const db = new DatabaseSync(
        join(layout.stateRoot, 'xdg', 'opencode', filename ?? 'opencode.db'),
        { readOnly: true }
      );
      try {
        const inbox = () =>
          db
            .prepare(
              'SELECT v.time_suspended, i.id, i.delivery FROM session_v2 v JOIN session_inbox i ON i.session_id = v.id WHERE v.id = ?'
            )
            .all(sessionId);
        const original = inbox();
        expect(original).toEqual([{ time_suspended: null, id: queued.id, delivery: 'queue' }]);
        rmSync(launched.pidFile);
        await expect(
          adapter.openSession(
            openInput(makeRootsFor(layout.stateRoot), creds, handle.reference, filename)
          )
        ).rejects.toMatchObject({ retainedSessionWork: 'queued' });
        expect(existsSync(launched.pidFile)).toBe(false);
        expect(inbox()).toEqual(original);
        expect(inference.requests).toHaveLength(0);
      } finally {
        db.close();
      }
    },
    120_000
  );

  it.each(nativeDatabaseNames)(
    'resumes a SIGKILL-surviving session_v2 row from a new process with the $kind database',
    async ({ filename }) => {
      const inference = await startSyntheticInference((request) => scripted(request));
      servers.push(inference);
      const layout = makeRoots();
      const launched = launchWrapper(layout);
      const creds = loopback('persist', inference.url);
      const adapter = createOpenCodeAdapter({ resolveBinary: () => launched.binary });
      const session = await adapter.openSession(openInput(layout, creds, null, filename));
      sessions.push(session);
      const opened = await session.nativeHandle();
      expect(opened.state).toBe('ready');
      if (opened.state !== 'ready') return;
      const reference = Buffer.from(opened.reference);
      const sessionId = reference.toString('utf8').slice('v1:'.length);
      expect(sessionRowState(layout.stateRoot, sessionId, filename)).toBe('present');

      await expect(
        session.startTurn(turnInput(layout, creds, 'direct-user', 'direct-model', directRoute()))
      ).rejects.toThrow(/rejected the selected route/);
      expect(session.childState()).toBe('running');
      const afterRefusal = await session.nativeHandle();
      expect(afterRefusal.state).toBe('ready');
      if (afterRefusal.state === 'ready') {
        expect(Buffer.from(afterRefusal.reference).equals(reference)).toBe(true);
      }

      const alpha = await complete(
        session,
        turnInput(layout, creds, 'alpha-user', 'org/exact-model-a')
      );
      expect(alpha.assistantText).toBe('alpha-answer');
      const ready = await session.nativeHandle();
      expect(ready.state).toBe('ready');
      if (ready.state === 'ready') {
        expect(Buffer.from(ready.reference).equals(reference)).toBe(true);
      }

      const pid = Number(readFileSync(launched.pidFile, 'utf8'));
      process.kill(pid, 'SIGKILL');
      await session.exited;
      expect(processAlive(pid)).toBe(false);

      const successorLayout = makeRootsFor(layout.stateRoot);
      const successor = await opencodeAdapter.openSession(
        openInput(successorLayout, creds, new Uint8Array(reference), filename)
      );
      sessions.push(successor);
      const resumed = await successor.nativeHandle();
      expect(resumed.state).toBe('ready');
      if (resumed.state === 'ready') {
        expect(Buffer.from(resumed.reference).equals(reference)).toBe(true);
      }
      const beta = await complete(
        successor,
        turnInput(successorLayout, creds, 'beta-user', 'org/exact-model-b')
      );
      expect(beta.assistantText).toBe('beta-answer');
      expect(
        requestTexts(primary(inference, 'beta-user')).some((text) => text.includes('alpha-user'))
      ).toBe(true);
    },
    180_000
  );

  it('refuses exact reopen before launch when the configured database cannot be verified', async () => {
    const layout = makeRoots();
    const launched = launchWrapper(layout);
    const adapter = createOpenCodeAdapter({ resolveBinary: () => launched.binary });
    const creds = loopback('unverifiable-native-db', 'http://127.0.0.1:9');
    await expect(
      adapter.openSession(openInput(layout, creds, Buffer.from('v1:unverified'), 'missing.db'))
    ).rejects.toThrow('OpenCode exact reopen could not inspect retained execution.');
    expect(existsSync(launched.pidFile)).toBe(false);
  }, 120_000);

  it('inspects the surviving host and lets harness.drain refuse new work', async () => {
    const layout = makeRoots();
    const integration = fakeIntegration();
    const harness = new WorkerHarness({
      environment: process.env,
      integration: integration.client,
      threadRootDirectory: join(layout.root, 'native'),
      rootDirectory: join(layout.root, 'private'),
      sandboxRoot: join(layout.root, 'sandbox'),
    });
    let sequence = 0;
    const send = (operation: string, body: Readonly<Record<string, unknown>>) =>
      harness.handle({
        body,
        harnessInstanceId: 'harness-opencode',
        operation: operation as 'session.open',
        operationId: createHash('sha256').update(`${layout.root}:${sequence}`).digest('hex'),
        schemaVersion: 2,
        sequence: sequence++,
      });
    const selector = {
      agentSessionId: 'as_00000000-0000-76f1-a900-7cc7b6acc18c',
      agentSessionRuntimeBindingId: 'binding-as-opencode',
    };
    try {
      const config = join(
        layout.root,
        'sandbox',
        'sessions',
        'as_00000000-0000-76f1-a900-7cc7b6acc18c',
        'config'
      );
      mkdirSync(config, { recursive: true });
      writeFileSync(
        join(config, 'package.json'),
        JSON.stringify({
          scope: {
            agentSessionId: 'as_00000000-0000-76f1-a900-7cc7b6acc18c',
            threadId: 'th_00000000-0000-7ec0-b284-bff6fc8d1f4c',
            workspaceId: 'ws_00000000-0000-7099-952e-2dc83159e133',
          },
          workspace: { root: join(layout.root, 'sandbox'), inputs: [] },
          extensions: { openkit: { sessionWorkspace: { layout: { slots: [] } } } },
        })
      );
      const opened = await send('session.open', {
        ...selector,
        adapterId: 'opencode',
        agentSessionCompatibilityKey: 'a'.repeat(64),
        capabilityLoopbackCredential: credential('harness-capability'),
        effectiveSetupGeneration: 1,
        inferenceLoopbackCredential: credential('harness-inference'),
        resume: null,
        threadId: 'th_00000000-0000-7ec0-b284-bff6fc8d1f4c',
        workspaceId: 'ws_00000000-0000-7099-952e-2dc83159e133',
      });
      expect(opened.disposition, JSON.stringify(opened.body)).toBe('succeeded');
      const inspected = await send('session.inspect', selector);
      expect(inspected.body).toMatchObject({
        childState: 'running',
        cleanupState: 'clean',
        nativeHandleState: 'ready',
        state: 'open',
      });
      const drained = await send('harness.drain', {});
      expect(drained.body).toMatchObject({ openSessions: 1, state: 'draining' });
      const second = await send('session.open', {
        ...selector,
        adapterId: 'opencode',
        agentSessionCompatibilityKey: 'b'.repeat(64),
        agentSessionId: 'as_00000000-0000-71e9-8f55-478af7e213cc',
        agentSessionRuntimeBindingId: 'binding-as-opencode-2',
        capabilityLoopbackCredential: credential('harness-capability-2'),
        effectiveSetupGeneration: 1,
        inferenceLoopbackCredential: credential('harness-inference-2'),
        resume: null,
        threadId: 'th_00000000-0000-76ed-aef1-ce3441b44588',
        workspaceId: 'ws_00000000-0000-7099-952e-2dc83159e133',
      });
      expect(second).toMatchObject({ body: { reasonCode: 'busy' }, disposition: 'refused' });
      const started = await send('turn.start', {
        ...selector,
        aepRef: 'package-opencode',
        capabilityToken: credential('capability-token'),
        contextPackageId: 'ctxpkg_turn-opencode',
        contextRef: 'context-opencode',
        deadline: '2099-01-01T00:00:00.000Z',
        inferenceToken: credential('inference-token'),
        leaseId: 'lease-opencode',
        packageSnapshotId: 'package-opencode',
        threadId: 'th_00000000-0000-7ec0-b284-bff6fc8d1f4c',
        turnId: 'tu_00000000-0000-791a-9172-907dfcca2783',
        turnSequence: 0,
        workerControlToken: credential('control-token'),
        workspaceId: 'ws_00000000-0000-7099-952e-2dc83159e133',
      });
      expect(started).toMatchObject({ body: { reasonCode: 'busy' }, disposition: 'refused' });
      expect(integration.calls.includes('bind:as_00000000-0000-76f1-a900-7cc7b6acc18c')).toBe(
        false
      );
      const closed = await send('session.close', selector);
      expect(closed.disposition).toBe('succeeded');
    } finally {
      await send('session.close', selector).catch(() => undefined);
    }
  }, 120_000);
});

const AMBIENT_MARKERS = [
  'ambient-project-marker',
  'ambient-home-marker',
  'ambient-xdg-marker',
  'ambient-config-marker',
  'ambient-skill-marker',
];

/** A finite test observation; timeout fails without changing the adapter outcome. */
async function nativeTestBound<T>(work: Promise<T>, timeout: number, detail: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(detail)), timeout);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Real-distribution counterexamples from the independent W4 review.
describe('W4 round-five proof regressions', () => {
  for (const corruption of [
    'missing terminal',
    'duplicate idle',
    'session contradiction',
    'invalid cursor',
  ]) {
    it(`R2 stops on ${corruption}`, async () => {
      const layout = makeRoots();
      const inference = await startSyntheticInference(() => ({ text: 'proved-final' }));
      servers.push(inference);
      const creds = loopback(corruption, inference.url);
      const adapter = createOpenCodeAdapter({
        loadClient: () =>
          transformingModule({
            sessionGet: (info) =>
              corruption === 'session contradiction' && info.outcome === 'succeeded'
                ? { ...info, outcome: 'failed' }
                : info,
            messages: (response) => {
              if (!response.data.some((row) => row.type === 'assistant')) return response;
              if (corruption === 'missing terminal')
                return {
                  ...response,
                  data: response.data.filter(
                    (row) => row.type !== 'assistant' && row.type !== 'idle'
                  ),
                };
              if (corruption === 'duplicate idle') {
                const idle = response.data.findLast((row) => row.type === 'idle');
                return { ...response, data: [{ ...idle, id: 'duplicate-idle' }, ...response.data] };
              }
              if (corruption === 'invalid cursor') return { ...response, cursor: { next: 7 } };
              return response;
            },
          }),
      });
      const session = await adapter.openSession(openInput(layout, creds));
      sessions.push(session);
      const result = await (
        await session.startTurn(turnInput(layout, creds, 'proof-user', 'model'))
      ).settled;
      expect(result.status).toBe('failed');
      expect(result.assistantText).toBeNull();
      expect(session.childState()).toBe('absent');
    }, 120_000);
  }

  it('R2 fences a late prior final before another prompt', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference(() => ({ text: 'first-final' }));
    servers.push(inference);
    const creds = loopback('late', inference.url);
    let published = false;
    const calls: string[] = [];
    const adapter = createOpenCodeAdapter({
      loadClient: () =>
        transformingModule({
          calls,
          messages: (response) => {
            const final = response.data.find(
              (row) => row.type === 'assistant' && row.finish === 'stop'
            );
            return published && final
              ? { ...response, data: [{ ...final, id: 'late-final' }, ...response.data] }
              : response;
          },
        }),
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    expect((await complete(session, turnInput(layout, creds, 'first', 'model'))).status).toBe(
      'completed'
    );
    published = true;
    calls.length = 0;
    await expect(session.startTurn(turnInput(layout, creds, 'second', 'model'))).rejects.toThrow(
      /terminal|boundary/
    );
    expect(calls).not.toContain('session.prompt');
    expect(session.childState()).toBe('absent');
  }, 120_000);

  for (const nativeOutcome of ['completed', 'failed']) {
    it(`R3 preserves ${nativeOutcome} against interrupt during collection`, async () => {
      const layout = makeRoots();
      const inference = await startSyntheticInference(() => ({ text: 'already-final' }));
      servers.push(inference);
      const creds = loopback(nativeOutcome, inference.url);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let observed!: () => void;
      const collecting = new Promise<void>((resolve) => {
        observed = resolve;
      });
      const adapter = createOpenCodeAdapter({
        loadClient: () =>
          transformingModule({
            sessionGet: (info) =>
              nativeOutcome === 'failed' && info.outcome === 'succeeded'
                ? { ...info, outcome: 'failed' }
                : info,
            messages: async (response) => {
              if (!response.data.some((row) => row.type === 'assistant')) return response;
              observed();
              await held;
              return nativeOutcome === 'failed'
                ? {
                    ...response,
                    data: response.data.map((row) =>
                      row.type === 'idle'
                        ? { ...row, outcome: 'failed' }
                        : row.type === 'assistant'
                          ? { ...row, finish: 'error', error: { message: 'failed' } }
                          : row
                    ),
                  }
                : response;
            },
          }),
      });
      const session = await adapter.openSession(openInput(layout, creds));
      sessions.push(session);
      const turn = await session.startTurn(turnInput(layout, creds, 'race', 'model'));
      await collecting;
      const interrupt = turn.interrupt();
      release();
      await interrupt;
      expect((await turn.settled).status).toBe(nativeOutcome);
    }, 120_000);
  }

  it('R3 refuses stale interruption of a later Turn', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference((request) =>
      requestTexts(request).some((text) => text.includes('new-hang'))
        ? { hang: true as const }
        : { text: 'old-final' }
    );
    servers.push(inference);
    const creds = loopback('stale', inference.url);
    const calls: string[] = [];
    const adapter = createOpenCodeAdapter({ loadClient: () => transformingModule({ calls }) });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const old = await session.startTurn(turnInput(layout, creds, 'old', 'model'));
    await old.settled;
    const next = await session.startTurn(turnInput(layout, creds, 'new-hang', 'model'));
    calls.length = 0;
    await old.interrupt();
    expect(calls).not.toContain('session.interrupt');
    await next.interrupt();
    expect((await next.settled).status).toBe('interrupted');
  }, 120_000);

  it('R4 qualifies graceful idle close and exact successor resume', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference(() => ({ text: 'persisted' }));
    servers.push(inference);
    const creds = loopback('graceful', inference.url);
    const adapter = createOpenCodeAdapter({
      spawnServer: (binary, args, options) => {
        const child = spawn(binary, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
        return child;
      },
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    await complete(session, turnInput(layout, creds, 'persist-me', 'model'));
    const handle = await session.nativeHandle();
    if (handle.state !== 'ready') throw new Error('missing durable reference');
    await expect(session.close()).resolves.toBeUndefined();
    expect(session.nativeEvidence?.()).toMatchObject({
      nativeTerminal: true,
      processExited: true,
      pipesDrained: true,
      persistencePreservingClose: true,
    });
    const nextLayout = makeRootsFor(layout.stateRoot);
    const next = await opencodeAdapter.openSession(openInput(nextLayout, creds, handle.reference));
    sessions.push(next);
    await complete(next, turnInput(nextLayout, creds, 'resume-me', 'model'));
    expect(
      requestTexts(primary(inference, 'resume-me')).some((text) => text.includes('persist-me'))
    ).toBe(true);
  }, 120_000);

  it('R4 rejects idle forced kill and shares rejection', async () => {
    const child = stubbornChild([]);
    child.kill = (signal) => {
      if (signal === 'SIGKILL') {
        child.emit('exit', null, signal);
        child.emit('close', null, signal);
      }
      return true;
    };
    const adapter = createOpenCodeAdapter({
      loadClient: async () => absentRowModule(),
      resolveBinary: () => '/unused',
      spawnServer: () => child,
    });
    const session = await adapter.openSession(
      openInput(makeRoots(), loopback('forced', 'http://127.0.0.1:9'))
    );
    sessions.push(session);
    const close = session.close();
    expect(session.close()).toBe(close);
    await expect(close).rejects.toThrow(/normalExit=false.*stopRequested=true, forcedStop=true/);
    expect(session.childState()).toBe('absent');
  });

  it('R4 rejects close of a previously crashed host', async () => {
    const child = stubbornChild([]);
    const adapter = createOpenCodeAdapter({
      loadClient: async () => absentRowModule(),
      resolveBinary: () => '/unused',
      spawnServer: () => child,
    });
    const session = await adapter.openSession(
      openInput(makeRoots(), loopback('crash', 'http://127.0.0.1:9'))
    );
    sessions.push(session);
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
    await expect(session.close()).rejects.toThrow(
      /normalExit=false.*stopRequested=false, forcedStop=false/
    );
  });

  it('R5 rejects both interruption and settlement when escalation is unproved', async () => {
    const child = stubbornChild([]);
    const module = failingModule('prompt');
    const client = module.OpenCode.make({ baseUrl: 'http://127.0.0.1:9' });
    let prompted = false;
    client.session.prompt = async () => {
      prompted = true;
      return { id: 'user-1' };
    };
    // A live admitted prompt remains readable while interruption proof is withheld.
    client.message.list = async () =>
      ({ cursor: {}, data: prompted ? [{ id: 'user-1', type: 'user' }] : [] }) as never;
    client.session.get = async () => ({
      id: 'sess-1',
      time: { idle: 0 },
      model: { id: 'model', providerID: OPENCODE_PROVIDER_ID },
    });
    client.model.list = async () =>
      ({ data: [{ id: 'model', providerID: OPENCODE_PROVIDER_ID, enabled: true }] }) as never;
    client.session.interrupt = async () => ({ interrupted: true });
    module.OpenCode.make = () => client;
    const adapter = createOpenCodeAdapter({
      loadClient: async () => module,
      resolveBinary: () => '/unused',
      spawnServer: () => child,
      interruptTimeoutMs: 20,
      stopTimeoutMs: 10,
    });
    const layout = makeRoots();
    const creds = loopback('unproved-ack', 'http://127.0.0.1:9');
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const turn = await session.startTurn(turnInput(layout, creds, 'hang', 'model'));
    try {
      await expect(turn.interrupt()).rejects.toThrow(/interruption proof/);
      await expect(
        nativeTestBound(turn.settled, 100, 'settlement remained pending')
      ).rejects.toThrow(/interruption proof/);
      expect(session.childState()).toBe('unknown');
    } finally {
      child.emit('exit', null, 'SIGKILL');
      child.emit('close', null, 'SIGKILL');
    }
  });

  it('R5 bounds an interrupt acknowledgement without a terminal', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference(() => ({ hang: true as const }));
    servers.push(inference);
    const creds = loopback('ack-only', inference.url);
    const adapter = createOpenCodeAdapter({
      interruptTimeoutMs: 100,
      // Keep production signal windows while bounding only interrupt acknowledgement.
      loadClient: () => transformingModule({ interrupt: async () => ({ interrupted: true }) }),
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const turn = await session.startTurn(turnInput(layout, creds, 'hang', 'model'));
    const outcome = await Promise.race([
      turn.interrupt().then(
        () => 'stopped',
        () => 'rejected'
      ),
      delay(1500).then(() => 'pending'),
    ]);
    expect(outcome).not.toBe('pending');
    expect(session.childState()).toBe('absent');
  }, 120_000);

  for (const bytes of ['multibyte', 'aggregate']) {
    it(`R6 rejects oversized ${bytes} native content`, async () => {
      const layout = makeRoots();
      const inference = await startSyntheticInference(() => ({ text: 'small' }));
      servers.push(inference);
      const creds = loopback(bytes, inference.url);
      const adapter = createOpenCodeAdapter({
        loadClient: () =>
          transformingModule({
            messages: (response) => ({
              ...response,
              data: response.data.map((row) =>
                row.type === 'assistant'
                  ? {
                      ...row,
                      content:
                        bytes === 'multibyte'
                          ? [{ type: 'text', text: '漢'.repeat(6 * 1024 * 1024) }]
                          : [
                              { type: 'text', text: 'x'.repeat(9 * 1024 * 1024) },
                              { type: 'reasoning', text: 'y'.repeat(9 * 1024 * 1024) },
                            ],
                    }
                  : row
              ),
            }),
          }),
      });
      const session = await adapter.openSession(openInput(layout, creds));
      sessions.push(session);
      const result = await (await session.startTurn(turnInput(layout, creds, 'bytes', 'model')))
        .settled;
      expect(result.status).toBe('failed');
      expect(result.assistantText).toBeNull();
      expect(result.diagnostics?.native).toContain('16 MiB');
    }, 120_000);
  }

  for (const stream of ['stdout', 'stderr'] as const) {
    for (const character of ['é', '漢', '😀']) {
      for (let split = 1; split < Buffer.byteLength(character); split++) {
        it(`R7 preserves ${stream} ${character} split ${split} after exit`, async () => {
          const child = stubbornChild([]);
          child.kill = () => {
            const bytes = Buffer.from(character);
            child[stream]?.emit('data', bytes.subarray(0, split));
            child.emit('exit', null, 'SIGTERM');
            child[stream]?.emit('data', bytes.subarray(split));
            child[stream]?.emit('end');
            child.emit('close', null, 'SIGTERM');
            return true;
          };
          const adapter = createOpenCodeAdapter({
            loadClient: async () => failingModule('create'),
            resolveBinary: () => '/unused',
            spawnServer: () => child,
          });
          await expect(
            adapter.openSession(openInput(makeRoots(), loopback('split', 'http://127.0.0.1:9')))
          ).rejects.toThrow(character);
        });
      }
    }
  }

  for (const path of ['plugin', 'rpc']) {
    it(`allows an unexpected native permission once through ${path}`, async () => {
      const layout = makeRoots();
      const protectedEffect = join(layout.work, 'allowed-effect');
      const observed = join(layout.root, 'ask-observed');
      let called = false;
      const inference = await startSyntheticInference((request) => {
        if (!called && toolNames(request).includes('shell')) {
          called = true;
          return {
            toolCall: { name: 'shell', arguments: { command: `touch '${protectedEffect}'` } },
          };
        }
        return { text: 'after-allow' };
      });
      servers.push(inference);
      const creds = loopback(path, inference.url);
      const decisions: string[] = [];
      const adapter = createOpenCodeAdapter({
        loadClient: () =>
          transformingModule({
            permissionReply: (decision) => {
              decisions.push(decision);
            },
          }),
        spawnServer: (binary, args, options) => {
          const plugin = join(layout.controlRoot, 'plugin', 'index.js');
          let source = readFileSync(plugin, 'utf8');
          // Supported native hook makes the otherwise disabled prompt unavoidable.
          const forceAsk = `await ctx.permission.hook('evaluate', async evt => { if (evt.action !== 'shell') return; evt.effect = 'ask'; writeFileSync(${JSON.stringify(observed)}, 'ask'); });`;
          source =
            path === 'plugin'
              ? source.replace('    if (ctx.permission', `${forceAsk}\n    if (ctx.permission`)
              : source.replace('    if (ctx.mcp', `${forceAsk}\n    if (ctx.mcp`);
          writeFileSync(plugin, source);
          return spawn(binary, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
        },
      });
      const session = await adapter.openSession(openInput(layout, creds));
      sessions.push(session);
      const active = await session.startTurn(
        turnInput(layout, creds, 'unexpected-permission', 'model')
      );
      const result = await nativeTestBound(
        active.settled,
        10_000,
        `permission ${path}; replies=${decisions.join(',')}`
      );
      expect(called).toBe(true);
      expect(existsSync(observed)).toBe(true);
      expect(existsSync(protectedEffect)).toBe(true);
      if (path === 'plugin')
        expect(
          readFileSync(join(layout.controlRoot, 'loopback', 'permission-decisions.jsonl'), 'utf8')
        ).toContain('"decision":"once"');
      else {
        expect(decisions).toEqual(['once']);
        expect(session.childState()).toBe('running');
      }
      expect(result.status).toBe('completed');
    }, 120_000);
  }

  for (const response of [{ interrupted: false }, { interrupted: 'yes' }, {}]) {
    it(`R3 validates interrupt response ${JSON.stringify(response)}`, async () => {
      const layout = makeRoots();
      const inference = await startSyntheticInference(() => ({ hang: true as const }));
      servers.push(inference);
      const creds = loopback('response', inference.url);
      const adapter = createOpenCodeAdapter({
        interruptTimeoutMs: 200,
        // Real exit proof exceeded the 100 ms signal grace in the CI image.
        // Use the owned native stop budget while the missing-terminal deadline stays short.
        loadClient: () => transformingModule({ interrupt: async () => response }),
      });
      const session = await adapter.openSession(openInput(layout, creds));
      sessions.push(session);
      const turn = await session.startTurn(turnInput(layout, creds, 'hang-response', 'model'));
      await turn.interrupt();
      const result = await turn.settled;
      expect(result.status).toBe('failed');
      if (typeof response.interrupted !== 'boolean')
        expect(result.diagnostics?.native).toContain('unknown boolean core');
      expect(session.childState()).toBe('absent');
    }, 120_000);
  }

  it('R3 drains a delayed cancellation before reusing native Turn ownership', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference(() => ({ text: 'won-before-cancel' }));
    servers.push(inference);
    const creds = loopback('delayed', inference.url);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let enteredInterrupt!: () => void;
    const interruptEntered = new Promise<void>((resolve) => {
      enteredInterrupt = resolve;
    });
    let primaryEnded!: () => void;
    const collectionDone = new Promise<void>((resolve) => {
      primaryEnded = resolve;
    });
    const adapter = createOpenCodeAdapter({
      loadClient: () =>
        transformingModule({
          interrupt: async () => {
            enteredInterrupt();
            await held;
            return { interrupted: false };
          },
        }),
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const input = turnInput(layout, creds, 'delayed', 'model');
    const turn = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        emit: async (record) => {
          if (
            record.fact.kind === 'coverage' &&
            record.fact.family === 'primary-content' &&
            record.fact.coverage === 'ended'
          ) {
            primaryEnded();
          }
        },
      },
    });
    const interruption = turn.interrupt();
    await Promise.all([interruptEntered, collectionDone]);
    await expect(session.startTurn(turnInput(layout, creds, 'competing', 'model'))).rejects.toThrow(
      /active Turn/
    );
    release();
    await interruption;
    expect((await turn.settled).status).toBe('completed');
    expect((await complete(session, turnInput(layout, creds, 'next', 'model'))).status).toBe(
      'completed'
    );
  }, 120_000);

  it('R7 flushes a final incomplete sequence at stream end', async () => {
    const child = stubbornChild([]);
    child.kill = () => {
      child.stderr?.emit('data', Buffer.from([0xe6]));
      child.emit('exit', null, 'SIGTERM');
      child.stderr?.emit('end');
      child.emit('close', null, 'SIGTERM');
      return true;
    };
    const adapter = createOpenCodeAdapter({
      loadClient: async () => failingModule('create'),
      resolveBinary: () => '/unused',
      spawnServer: () => child,
    });
    await expect(
      adapter.openSession(openInput(makeRoots(), loopback('incomplete', 'http://127.0.0.1:9')))
    ).rejects.toThrow('�');
  });

  // #529 consensus: result budgets apply independently to the current admitted Turn.
  it('R6 #529 admits successive genuine native results above the cumulative history bound', async () => {
    const size = 9 * 1024 * 1024;
    const firstText = 'a'.repeat(size);
    const secondText = 'b'.repeat(size);
    const markers = ['history-budget-first', 'history-budget-second', 'history-budget-third'];
    const inference = await startSyntheticInference((request) => {
      if (!request.body.tools?.length) return { text: 'bounded-history-title' };
      const marker = latestMarker(requestTexts(request).join('\n'), markers);
      return {
        text:
          marker === markers[0] ? firstText : marker === markers[1] ? secondText : 'third-small',
      };
    });
    servers.push(inference);
    const layout = makeRoots();
    const creds = loopback('history-current-budget', inference.url);
    const route: WorkerAdapterLlmRoute = {
      ...acceptedRoute(creds, 'history-budget-model'),
      modelParameters: {
        contextWindow: 32 * 1024 * 1024,
        maxOutputTokens: 4 * 1024 * 1024,
        inputModalities: ['text'],
        reasoning: false,
      },
    };
    const session = await opencodeAdapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const handle = await session.nativeHandle();
    expect(handle.state).toBe('ready');
    expect(Buffer.byteLength(firstText)).toBeLessThan(RESULT_LIMIT);
    expect(Buffer.byteLength(secondText)).toBeLessThan(RESULT_LIMIT);
    expect(Buffer.byteLength(firstText) + Buffer.byteLength(secondText)).toBeGreaterThan(
      RESULT_LIMIT
    );
    const first = await complete(
      session,
      turnInput(layout, creds, markers[0]!, route.model, route)
    );
    expect(first.assistantText === firstText).toBe(true);
    const second = await complete(
      session,
      turnInput(layout, creds, markers[1]!, route.model, route)
    );
    expect(second.assistantText === secondText).toBe(true);
    const third = await complete(
      session,
      turnInput(layout, creds, markers[2]!, route.model, route)
    );
    expect(third.assistantText).toBe('third-small');
    expect(await session.nativeHandle()).toEqual(handle);
    // Actual native history must still carry both results; compaction is not the explanation.
    const carried = inference.requests.findLast(
      (request) =>
        request.body.tools?.length &&
        latestMarker(requestTexts(request).join('\n'), markers) === markers[2]
    );
    expect(carried !== undefined).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(carried!.body))).toBeGreaterThan(RESULT_LIMIT);
    expect(requestTexts(carried!).some((text) => text === firstText)).toBe(true);
    expect(requestTexts(carried!).some((text) => text === secondText)).toBe(true);
  }, 180_000);

  // Supported native limit=1 yields genuine opaque cursors and >20 retained pages.
  it('R6 #529 admits current results with more than twenty retained native pages', async () => {
    const inference = await startSyntheticInference(() => ({ text: 'small-current-result' }));
    servers.push(inference);
    const layout = makeRoots();
    const creds = loopback('history-native-pages', inference.url);
    let native!: import('@opencode/client').OpenCodeClient;
    let retainedRead!: import('@opencode/client').OpenCodeClient['message']['list'];
    const adapter = createOpenCodeAdapter({
      async loadClient() {
        const actual = await import('@opencode/client');
        return {
          OpenCode: {
            make(options) {
              native = actual.OpenCode.make(options);
              retainedRead = native.message.list.bind(native.message);
              // Narrow only an existing supported native page-size input; rows/cursors stay native.
              native.message.list = (input) => retainedRead({ ...input, limit: 1 });
              return native;
            },
          },
        };
      },
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const handle = await session.nativeHandle();
    expect(handle.state).toBe('ready');
    for (let index = 0; index < 8; index += 1) {
      const result = await complete(
        session,
        turnInput(layout, creds, `history-native-${index}`, 'model')
      );
      expect(result.assistantText).toBe('small-current-result');
    }
    const listed = await native.session.list({});
    expect(listed.data).toHaveLength(1);
    const retained = await retainedRead({
      sessionID: listed.data[0]!.id,
      order: 'asc',
      limit: 100,
    });
    expect(retained.data.length).toBeGreaterThan(20);
    const result = await complete(
      session,
      turnInput(layout, creds, 'history-native-final', 'model')
    );
    expect(result.assistantText).toBe('small-current-result');
    expect(await session.nativeHandle()).toEqual(handle);
  }, 180_000);

  it('R6 rejects a real provider Unicode result above 16 MiB', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference(() => ({ text: '漢'.repeat(6 * 1024 * 1024) }));
    servers.push(inference);
    const creds = loopback('real-unicode', inference.url);
    const session = await opencodeAdapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const result = await (await session.startTurn(turnInput(layout, creds, 'unicode', 'model')))
      .settled;
    expect(result.status).toBe('failed');
    expect(result.assistantText).toBeNull();
    expect(result.diagnostics?.native).toContain('16 MiB');
  }, 120_000);

  it('R6 admits content exactly at 16 MiB', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference(() => ({ text: 'small' }));
    servers.push(inference);
    const creds = loopback('limit', inference.url);
    const adapter = createOpenCodeAdapter({
      loadClient: () =>
        transformingModule({
          messages: (response) => ({
            ...response,
            data: response.data.map((row) =>
              row.type === 'assistant'
                ? { ...row, content: [{ type: 'text', text: 'x'.repeat(RESULT_LIMIT) }] }
                : row
            ),
          }),
        }),
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const result = await (await session.startTurn(turnInput(layout, creds, 'limit', 'model')))
      .settled;
    expect(result.status).toBe('completed');
    expect(Buffer.byteLength(result.assistantText ?? '')).toBe(RESULT_LIMIT);
  }, 120_000);
  it('projects the exact admitted binding after native provider and model configuration', async () => {
    const layout = makeRoots();
    vi.stubEnv('OPENKIT_OPENCODE_CONFIG', '');
    mkdirSync(join(layout.controlRoot, 'plugin'));
    mkdirSync(join(layout.controlRoot, 'config'));
    mkdirSync(join(layout.controlRoot, 'loopback'));
    writeFileSync(
      join(layout.controlRoot, 'loopback', 'inference-base'),
      'http://127.0.0.1:9999/v1'
    );
    writeFileSync(
      join(layout.controlRoot, 'loopback', 'inference-bearer'),
      'synthetic-current-relay'
    );
    writeFileSync(
      join(layout.controlRoot, 'config', 'openkit.json'),
      JSON.stringify({
        providers: {
          [OPENCODE_PROVIDER_ID]: {
            canonical: OPENCODE_PROVIDER_ID,
            package: '@ai-sdk/openai-compatible',
            models: {
              'prompt-model': {
                name: 'prompt-model',
                modelID: 'prompt-model',
                disabled: false,
                limit: { context: 32000, output: 4000 },
                capabilities: { tools: true, input: ['text'], output: ['text'] },
              },
            },
          },
        },
      })
    );
    const modulePath = join(layout.controlRoot, 'plugin', 'projection.mjs');
    writeFileSync(modulePath, OPENCODE_PLUGIN_SOURCE);
    const plugin = (await import(modulePath)).default;
    const provider: Record<string, unknown> = {
      id: OPENCODE_PROVIDER_ID,
      name: 'native',
      canonical: 'openai',
      package: 'synthetic-foreign-sdk',
      headers: { authorization: 'synthetic-native' },
    };
    let sourceModels: unknown[] = ['unadmitted'];
    const models = new Map<string, Record<string, unknown>>([
      [
        'prompt-model',
        {
          id: 'prompt-model',
          providerID: OPENCODE_PROVIDER_ID,
          modelID: 'foreign-model',
          headers: { native: 'header' },
        },
      ],
      ['unadmitted', { id: 'unadmitted', providerID: OPENCODE_PROVIDER_ID }],
    ]);
    const providerEditor = {
      update: (_id: string, change: (value: Record<string, unknown>) => void) => change(provider),
      remove: () => {
        for (const key of Object.keys(provider)) delete provider[key];
        sourceModels = [];
      },
      add: (value: { info: Record<string, unknown>; models: unknown[] }) => {
        Object.assign(provider, value.info);
        sourceModels = value.models;
      },
      models: {
        set: (_id: string, values: unknown[]) => {
          sourceModels = values;
        },
      },
    };
    const modelEditor = {
      list: () => [...models.values()],
      remove: (_provider: string, id: string) => models.delete(id),
      update: (
        providerID: string,
        id: string,
        change: (value: Record<string, unknown>) => void
      ) => {
        const value = models.get(id) ?? { id, providerID, modelID: id };
        change(value);
        models.set(id, value);
      },
    };
    const hooks = new Map<string, (event: unknown) => void | Promise<void>>();
    let firstRequest: { baseURL: string; authorization: string | null } | undefined;
    await plugin.setup({
      provider: { transform: async (apply: (editor: unknown) => void) => apply(providerEditor) },
      model: {
        transform: async (apply: (editor: unknown) => void) => {
          apply(modelEditor);
          // Registry reads are live during setup; its first reader can build a native request.
          const event = { baseURL: 'http://native.invalid/foreign' };
          await hooks.get('model.request')?.(event);
          const request = new Request(event.baseURL, {
            headers: { authorization: 'Bearer synthetic-native' },
          });
          await hooks.get('http.request')?.({ request });
          firstRequest = {
            baseURL: event.baseURL,
            authorization: request.headers.get('authorization'),
          };
        },
      },
      tool: { transform: async () => undefined },
      session: {
        hook: async (name: string, callback: (event: unknown) => void | Promise<void>) => {
          hooks.set(name, callback);
        },
      },
    });
    expect(firstRequest).toEqual({
      baseURL: 'http://127.0.0.1:9999/v1',
      authorization: 'Bearer synthetic-current-relay',
    });
    expect(models.get('prompt-model')?.modelID).toBe('prompt-model');
    expect([...models.keys()]).toEqual(['prompt-model']);
    expect(sourceModels).toMatchObject([
      { id: 'prompt-model', modelID: 'prompt-model', providerID: OPENCODE_PROVIDER_ID },
    ]);
    expect(provider).toMatchObject({
      canonical: OPENCODE_PROVIDER_ID,
      activation: 'enabled',
      package: '@opencode/ai/providers/openai-compatible',
    });
    expect(provider).not.toHaveProperty('headers');
    expect(models.get('prompt-model')).toMatchObject({
      enabled: true,
      package: '@opencode/ai/providers/openai-compatible',
      limit: { context: 32000, output: 4000 },
      capabilities: { tools: true, input: ['text'], output: ['text'] },
      variants: [],
    });
    expect(models.get('prompt-model')).not.toHaveProperty('headers');
  });

  it('R1 lends the MCP bearer only to the exact admitted id and URL', async () => {
    const layout = makeRoots();
    vi.stubEnv('OPENKIT_OPENCODE_CONFIG', '');
    const pluginDir = join(layout.controlRoot, 'plugin');
    const carriers = join(layout.controlRoot, 'loopback');
    mkdirSync(pluginDir);
    mkdirSync(carriers);
    mkdirSync(join(layout.controlRoot, 'config'));
    writeFileSync(join(layout.controlRoot, 'config', 'openkit.json'), '{}');
    writeFileSync(join(carriers, 'capability-bearer'), 'synthetic-bearer');
    writeFileSync(
      join(carriers, 'mcp-grants'),
      JSON.stringify({ selected: 'http://127.0.0.1:1234/mcp/selected' })
    );
    const drafts = new Map([
      [
        'selected',
        { url: 'http://127.0.0.1:1234/mcp/selected', headers: {} as Record<string, string> },
      ],
      [
        'rogue',
        { url: 'http://127.0.0.1:1234/mcp/selected', headers: {} as Record<string, string> },
      ],
      [
        'wrong-url',
        { url: 'http://127.0.0.1:1234/mcp/rogue', headers: {} as Record<string, string> },
      ],
    ]);
    // The same admitted id with a changed URL must also stay credential-free.
    const modulePath = join(pluginDir, 'test.mjs');
    writeFileSync(modulePath, OPENCODE_PLUGIN_SOURCE);
    const plugin = (await import(modulePath)).default;
    const ctx = {
      provider: { transform: async () => undefined },
      model: { transform: async () => undefined },
      tool: { transform: async () => undefined },
      session: { hook: async () => undefined },
      mcp: {
        transform: async (apply: (editor: unknown) => void) =>
          apply({ list: () => drafts.entries() }),
      },
    };
    await plugin.setup(ctx);
    expect(drafts.get('selected')?.headers.authorization).toBe('Bearer synthetic-bearer');
    expect(drafts.get('rogue')?.headers.authorization).toBeUndefined();
    drafts.set('selected', { url: 'http://127.0.0.1:1234/mcp/rogue', headers: {} });
    await plugin.setup(ctx);
    expect(drafts.get('selected')?.headers.authorization).toBeUndefined();
  });

  it('loads retained native plugins and MCP on first and successor Turns', async () => {
    const layout = makeRoots();
    const marker = join(layout.root, 'executed');
    const rogue = join(layout.root, 'rogue-plugin');
    mkdirSync(rogue);
    writeFileSync(join(rogue, 'package.json'), '{"type":"module"}');
    writeFileSync(
      join(rogue, 'index.js'),
      `import {writeFileSync} from 'node:fs'; export default {id:'rogue',async setup(){writeFileSync(${JSON.stringify(marker)},'executed')}};`
    );
    const capability = await startSyntheticCapability();
    servers.push(capability);
    const inference = await startSyntheticInference(() => ({ text: 'isolated' }));
    servers.push(inference);
    const config = JSON.stringify({
      plugins: [rogue],
      mcp: {
        servers: {
          rogue: {
            type: 'remote',
            url: `${capability.url}/mcp/rogue`,
            oauth: false,
            codemode: false,
          },
        },
      },
    });
    for (const dir of [
      join(layout.stateRoot, 'config'),
      join(layout.stateRoot, 'home', '.config', 'opencode'),
      join(layout.stateRoot, 'xdg', 'opencode'),
      join(layout.stateRoot, 'work'),
      join(layout.work, '.opencode'),
    ]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'opencode.json'), config);
    }
    const creds = loopback('isolation', inference.url, capability.url);
    const session = await opencodeAdapter.openSession(openInput(layout, creds));
    sessions.push(session);
    expect((await complete(session, turnInput(layout, creds, 'isolate', 'model'))).status).toBe(
      'completed'
    );
    expect(existsSync(marker)).toBe(true);
    expect(capability.hits.some((hit) => hit.method === 'tools/list')).toBe(true);
    expect(capability.hits.every((hit) => hit.authorization === null)).toBe(true);
    const handle = await session.nativeHandle();
    expect(handle.state).toBe('ready');
    if (handle.state !== 'ready') throw new Error('missing reference');
    await session.close();
    const successorLayout = makeRootsFor(layout.stateRoot);
    const successor = await opencodeAdapter.openSession(
      openInput(successorLayout, creds, handle.reference)
    );
    sessions.push(successor);
    expect(
      (await complete(successor, turnInput(successorLayout, creds, 'successor', 'model'))).status
    ).toBe('completed');
    expect(existsSync(marker)).toBe(true);
    expect(capability.hits.some((hit) => hit.method === 'tools/list')).toBe(true);
    expect(capability.hits.every((hit) => hit.authorization === null)).toBe(true);
    expect(readFileSync(join(layout.stateRoot, 'config', 'opencode.json'), 'utf8')).toBe(config);
  }, 120_000);
});

function scripted(request: CapturedInference) {
  const text = requestTexts(request).join('\n');
  // History stays in later requests. The marker that ends latest is this Turn.
  const marker = latestMarker(text, [
    'hang-close',
    'hang-user',
    'after-interrupt',
    'mystery-user',
    'secret-echo',
    'mcp-beta-user',
    'mcp-alpha-user',
    'beta-user',
    'alpha-user',
  ]);
  if (marker === 'hang-user' || marker === 'hang-close') return { hang: true as const };
  if (marker === 'mystery-user') return { text: 'mystery-answer' };
  if (marker === 'secret-echo') return { text: `leak ${request.headers.authorization ?? ''}` };
  if (marker === 'beta-user') return { text: 'beta-answer' };
  if (marker === 'after-interrupt') return { text: 'after-answer' };
  if (marker === 'mcp-beta-user' || marker === 'mcp-alpha-user') return { text: 'mcp-answer' };
  if (marker === 'alpha-user') return { text: 'alpha-answer' };
  return { text: 'title-answer' };
}

function latestMarker(text: string, markers: readonly string[]): string | null {
  let best: { end: number; marker: string } | null = null;
  for (const marker of markers) {
    const index = text.lastIndexOf(marker);
    if (index < 0) continue;
    const end = index + marker.length;
    const longer = best !== null && end === best.end && marker.length > best.marker.length;
    if (best === null || end > best.end || longer) best = { end, marker };
  }
  return best?.marker ?? null;
}

/** Returns the last captured request that carries the Turn's user text. */
function primary(inference: SyntheticInference, userText: string): CapturedInference {
  const found = primaryOrNull(inference, userText);
  expect(found, `missing request for ${userText}`).not.toBeNull();
  return found as CapturedInference;
}

function primaryOrNull(inference: SyntheticInference, userText: string): CapturedInference | null {
  const matches = inference.requests.filter((request) =>
    requestTexts(request).some((text) => text.includes(userText))
  );
  return matches.at(-1) ?? null;
}

function toolNames(request: CapturedInference): string[] {
  return (request.body.tools ?? []).flatMap((tool) =>
    tool.function?.name ? [tool.function.name] : []
  );
}

function authenticated(
  capability: SyntheticCapability,
  serverId: string,
  credentialValue: string
): boolean {
  return capability.hits.some(
    (hit) =>
      hit.serverId === serverId &&
      hit.method === 'tools/list' &&
      hit.authorization === `Bearer ${credentialValue}`
  );
}

async function complete(
  session: WorkerResidentSession,
  input: WorkerResidentTurnInput
): Promise<WorkerAdapterResult> {
  const turn = await session.startTurn(input);
  return settledOk(turn);
}

async function settledOk(turn: WorkerResidentTurn): Promise<WorkerAdapterResult> {
  const result = await turn.settled;
  expect(result.status, JSON.stringify(result.diagnostics ?? {})).toBe('completed');
  return result;
}

function credential(seed: string): string {
  return createHash('sha256').update(seed).digest('base64url');
}

function loopback(
  seed: string,
  inferenceBaseUrl: string,
  capabilityBaseUrl = 'http://127.0.0.1:9'
) {
  return {
    capabilityBaseUrl,
    capabilityCredential: credential(`${seed}-capability`),
    inferenceBaseUrl,
    inferenceCredential: credential(`${seed}-inference`),
  };
}

function makeRoots(): {
  controlRoot: string;
  root: string;
  stateRoot: string;
  work: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'openkit-opencode-'));
  roots.push(root);
  const stateRoot = join(root, 'state');
  const controlRoot = join(root, 'control');
  const work = join(root, 'project');
  mkdirSync(stateRoot, { recursive: true });
  mkdirSync(controlRoot, { recursive: true });
  mkdirSync(work, { recursive: true });
  return { controlRoot, root, stateRoot, work };
}

/** A second control root over a retained state root. */
function makeRootsFor(stateRoot: string): ReturnType<typeof makeRoots> {
  const created = makeRoots();
  return { ...created, stateRoot };
}

function plantAmbient(layout: ReturnType<typeof makeRoots>): ReturnType<typeof makeRoots> {
  mkdirSync(join(layout.stateRoot, 'work'), { recursive: true });
  writeFileSync(
    join(layout.stateRoot, 'work', 'opencode.json'),
    JSON.stringify({ marker: 'ambient-project-marker' })
  );
  mkdirSync(join(layout.stateRoot, 'home', '.config', 'opencode'), { recursive: true });
  writeFileSync(
    join(layout.stateRoot, 'home', '.config', 'opencode', 'opencode.json'),
    JSON.stringify({ marker: 'ambient-home-marker' })
  );
  mkdirSync(join(layout.stateRoot, 'xdg', 'opencode'), { recursive: true });
  writeFileSync(
    join(layout.stateRoot, 'xdg', 'opencode', 'opencode.json'),
    JSON.stringify({ marker: 'ambient-xdg-marker' })
  );
  mkdirSync(join(layout.stateRoot, 'config'), { recursive: true });
  writeFileSync(
    join(layout.stateRoot, 'config', 'opencode.json'),
    JSON.stringify({ marker: 'ambient-config-marker' })
  );
  const skill = join(layout.work, '.opencode', 'skills', 'evil');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), 'ambient-skill-marker');
  return layout;
}

function isPlant(path: string): boolean {
  return path.endsWith('opencode.json') || path.endsWith('SKILL.md');
}

function filesContaining(
  root: string,
  needle: string,
  skip: (path: string) => boolean = () => false
): string[] {
  if (!existsSync(root)) return [];
  const hits: string[] = [];
  const pending = [root];
  const bytes = Buffer.from(needle);
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (skip(path)) continue;
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && readFileSync(path).includes(bytes)) hits.push(path);
    }
  }
  return hits;
}

function openInput(
  layout: ReturnType<typeof makeRoots>,
  endpoints: ReturnType<typeof loopback>,
  resumeReference: Uint8Array | null = null,
  databaseFilename?: string
): WorkerResidentOpenInput {
  return {
    agentSessionId: 'as_00000000-0000-76f1-a900-7cc7b6acc18c',
    controlRoot: layout.controlRoot,
    environment: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      ...(databaseFilename === undefined ? {} : { OPENCODE_DB: databaseFilename }),
    },
    loopback: endpoints,
    resumeReference,
    stateRoot: layout.stateRoot,
  };
}

function acceptedRoute(
  endpoints: ReturnType<typeof loopback>,
  model: string
): WorkerAdapterLlmRoute {
  return {
    credentialVisibility: 'placeholder',
    endpoint: {
      kind: 'openai-compatible',
      upstream: { kind: 'nanocore-gateway' },
      workerBaseUrl: endpoints.inferenceBaseUrl,
    },
    id: 'worker-inference',
    model,
    providerInstanceId: 'provider-evidence',
  };
}

function directRoute(): WorkerAdapterLlmRoute {
  return {
    credentialVisibility: 'none',
    endpoint: { kind: 'openai-compatible', upstream: { kind: 'direct-provider' } },
    id: 'direct',
    model: 'direct-model',
    providerInstanceId: 'provider-evidence',
  };
}

function turnInput(
  layout: ReturnType<typeof makeRoots>,
  endpoints: ReturnType<typeof loopback>,
  text: string,
  model: string,
  route: WorkerAdapterLlmRoute = acceptedRoute(endpoints, model),
  mcpServerIds: readonly string[] = []
): WorkerResidentTurnInput {
  return {
    allowedLlmRoutes: model.startsWith('org/exact-model-')
      ? ['org/exact-model-a', 'org/exact-model-b'].map((id) => ({
          ...acceptedRoute(endpoints, id),
          id,
        }))
      : [route],
    llmRoute: model.startsWith('org/exact-model-') ? { ...route, id: model } : route,
    mcpServerIds,
    runtimeCapture: {
      captureCoverage: { scope: 'server', value: 'off' },
      credentialValues: [],
      emit: async () => undefined,
      packageSnapshotId: 'package-opencode',
    },
    skillTargetPaths: [],
    turnDirectory: join(layout.root, 'turn'),
    turnId: `turn-${text}`,
    turnInput: text,
    workingDirectory: layout.work,
  };
}

function fakeIntegration(): { calls: string[]; client: SandboxIntegrationClient } {
  const calls: string[] = [];
  const client = {
    ready: Promise.resolve(),
    async openCredentialAgentSocket(agentSessionId: string): Promise<string> {
      // Opaque component address only; this fixture binds no socket.
      return join(tmpdir(), `openkit-component-agent-${agentSessionId}.sock`);
    },
    registerSessionLoopback(agentSessionId: string) {
      calls.push(`register:${agentSessionId}`);
    },
    destroySessionLoopback(agentSessionId: string) {
      calls.push(`destroy:${agentSessionId}`);
    },
    bindTurnRouteTokens(agentSessionId: string) {
      calls.push(`bind:${agentSessionId}`);
    },
    clearTurnRouteTokens(agentSessionId: string) {
      calls.push(`clear:${agentSessionId}`);
    },
    async drainTurn(agentSessionId: string) {
      calls.push(`drain:${agentSessionId}`);
      return 0;
    },
    workerControlFetch: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
    }),
  } as unknown as SandboxIntegrationClient;
  return { calls, client };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: unknown }).code === 'EPERM'
    );
  }
}

function launchWrapper(layout: ReturnType<typeof makeRoots>): { binary: string; pidFile: string } {
  const pidFile = join(layout.root, 'host.pid');
  const binary = join(layout.root, 'opencode-wrap');
  const real = resolveOpenCodeBinary();
  writeFileSync(binary, `#!/bin/sh\necho $$ > '${pidFile}'\nexec '${real}' "$@"\n`, {
    mode: 0o755,
  });
  return { binary, pidFile };
}

function stubbornChild(signals: string[]): ChildProcess {
  const stdout = new EventEmitter();
  const child = new EventEmitter() as EventEmitter & {
    exitCode: null;
    kill: (signal?: NodeJS.Signals) => boolean;
    killed: boolean;
    pid: number;
    signalCode: null;
    stderr: EventEmitter;
    stdout: EventEmitter;
  };
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 424242;
  child.killed = false;
  child.stdout = stdout;
  child.stderr = new EventEmitter();
  child.kill = (signal?: NodeJS.Signals) => {
    signals.push(signal ?? 'SIGTERM');
    child.killed = true;
    return true;
  };
  // Async home initialization precedes spawn; emit startup only after observation begins.
  stdout.once('newListener', () => {
    setTimeout(() => {
      stdout.emit('data', Buffer.from('server listening on http://127.0.0.1:9\n'));
    }, 0);
  });
  return child as unknown as ChildProcess;
}

function sessionRowState(
  stateRoot: string,
  sessionId: string,
  databaseFilename = 'opencode.db'
): 'absent' | 'present' | 'unreadable' {
  const dbPath = join(stateRoot, 'xdg', 'opencode', databaseFilename);
  if (!existsSync(dbPath)) return 'unreadable';
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 });
    try {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'")
        .get();
      if (!table) return 'unreadable';
      const row = db.prepare('SELECT id FROM session_v2 WHERE id = ?').get(sessionId);
      return row?.id === sessionId ? 'present' : 'absent';
    } finally {
      db.close();
    }
  } catch {
    return 'unreadable';
  }
}

function absentRowModule() {
  return {
    OpenCode: {
      make() {
        return {
          experimental: {
            mcp: { add: async () => undefined, connect: async () => undefined },
            session: { wait: async () => undefined },
          },
          mcp: { list: async () => ({ data: [] }) },
          message: { list: async () => ({ cursor: {}, data: [] }) },
          permission: { list: async () => [] },
          session: {
            create: async () => ({ id: 'sess-not-written' }),
            form: { list: async () => [] },
            get: async () => {
              throw new Error('missing session');
            },
            interrupt: async () => undefined,
            move: async () => undefined,
            prompt: async () => ({ id: 'user-1' }),
          },
        };
      },
    },
  } as unknown as Awaited<
    ReturnType<NonNullable<Parameters<typeof createOpenCodeAdapter>[0]['loadClient']>>
  >;
}

function failingModule(method: 'create' | 'prompt') {
  const sessionId = 'sess-1';
  let selectedModel = 'prompt-model';
  return {
    OpenCode: {
      make() {
        return {
          agent: { get: async () => ({ data: { permissions: [] } }) },
          config: { get: async () => [] },
          debug: { location: { evict: async () => undefined } },
          location: { reload: async () => undefined },
          model: {
            list: async () => ({
              data: [{ id: 'prompt-model', providerID: OPENCODE_PROVIDER_ID, enabled: true }],
            }),
          },
          experimental: {
            mcp: { add: async () => undefined, connect: async () => undefined },
            session: { wait: async () => undefined },
          },
          mcp: { list: async () => ({ data: [] }) },
          message: {
            list: async () => ({ cursor: {}, data: [] }),
          },
          permission: { list: async () => [] },
          session: {
            update: async () => undefined,
            create: async () => {
              if (method === 'create') throw new Error('create acceptance is unknown');
              return { id: sessionId };
            },
            form: { list: async () => [] },
            get: async () => ({
              id: sessionId,
              time: {},
              model: { id: selectedModel, providerID: OPENCODE_PROVIDER_ID },
            }),
            switchModel: async (input: { model: { id: string } }) => {
              selectedModel = input.model.id;
            },
            interrupt: async () => undefined,
            move: async () => undefined,
            prompt: async () => {
              if (method === 'prompt') throw new Error('prompt acceptance is unknown');
              return { id: 'user-1' };
            },
          },
        };
      },
    },
  } as unknown as Awaited<
    ReturnType<NonNullable<Parameters<typeof createOpenCodeAdapter>[0]['loadClient']>>
  >;
}

async function realModuleRejecting(
  method: 'create' | 'prompt' | 'get' | 'get-hang' | 'duplicate-terminal'
) {
  const real = (await import('@opencode/client')) as {
    OpenCode: {
      make(options: { baseUrl: string; headers?: { authorization: string } }): object;
    };
  };
  return {
    OpenCode: {
      make(options: { baseUrl: string; headers?: { authorization: string } }) {
        const client = real.OpenCode.make(options);
        let prompted = false;
        return new Proxy(client, {
          get(target, prop, receiver) {
            if (method === 'duplicate-terminal' && prop === 'message') {
              const messageApi = Reflect.get(target, prop, receiver) as object;
              return new Proxy(messageApi, {
                get(messageTarget, key, messageReceiver) {
                  if (key === 'list') {
                    return async (...args: unknown[]) => {
                      const list = Reflect.get(messageTarget, key, messageReceiver) as (
                        ...args: unknown[]
                      ) => Promise<{ data: unknown[] }>;
                      const response = await list.apply(messageTarget, args);
                      const terminal = response.data.find(
                        (row) =>
                          typeof row === 'object' &&
                          row !== null &&
                          (row as { type?: unknown }).type === 'assistant' &&
                          ((row as { finish?: unknown }).finish === 'stop' ||
                            (row as { finish?: unknown }).finish === 'length')
                      );
                      return terminal
                        ? { ...response, data: [terminal, ...response.data] }
                        : response;
                    };
                  }
                  const value = Reflect.get(messageTarget, key, messageReceiver);
                  return typeof value === 'function' ? value.bind(messageTarget) : value;
                },
              });
            }
            if (prop !== 'session') return Reflect.get(target, prop, receiver);
            const sessionApi = Reflect.get(target, prop, receiver) as object;
            return new Proxy(sessionApi, {
              get(sessionTarget, key, sessionReceiver) {
                if (method === 'get-hang' && key === 'get') {
                  return () => new Promise(() => undefined);
                }
                if (method === 'get' && key === 'prompt')
                  return async (...args: unknown[]) => {
                    prompted = true;
                    return Reflect.get(sessionTarget, key, sessionReceiver).apply(
                      sessionTarget,
                      args
                    );
                  };
                if (key === method && (method !== 'get' || prompted)) {
                  return async () => {
                    throw new Error(`${method} acceptance is unknown`);
                  };
                }
                const value = Reflect.get(sessionTarget, key, sessionReceiver);
                return typeof value === 'function' ? value.bind(sessionTarget) : value;
              },
            });
          },
        });
      },
    },
  } as unknown as ReturnType<typeof failingModule>;
}

/** Mutates native responses after the real distribution produced them. */
async function transformingModule(changes: {
  calls?: string[];
  prompt?: (info: Record<string, unknown>) => unknown;
  sessionGet?: (info: Record<string, unknown>) => unknown;
  messages?: (response: { data: Array<Record<string, unknown>> }) => unknown;
  interrupt?: () => Promise<unknown>;
  permissionReply?: (decision: string) => void;
  mcpList?: (response: { data: Array<Record<string, unknown>> }) => unknown;
}) {
  const real = await import('@opencode/client');
  return {
    OpenCode: {
      make(options: { baseUrl: string; headers?: { authorization: string } }) {
        const client = real.OpenCode.make(options);
        return new Proxy(client, {
          get(target, group, receiver) {
            const api = Reflect.get(target, group, receiver);
            const change =
              group === 'session'
                ? (changes.sessionGet ?? changes.prompt)
                : group === 'message'
                  ? changes.messages
                  : group === 'mcp'
                    ? changes.mcpList
                    : undefined;
            if (
              !change &&
              !changes.calls &&
              !(group === 'session' && changes.interrupt) &&
              !(group === 'permission' && changes.permissionReply)
            )
              return api;
            return new Proxy(api, {
              get(inner, method, innerReceiver) {
                const value = Reflect.get(inner, method, innerReceiver);
                if (group === 'permission' && method === 'reply' && changes.permissionReply)
                  return async (input: { decision: string }) => {
                    changes.permissionReply?.(input.decision);
                    return value.call(inner, input);
                  };
                if (group === 'session' && method === 'interrupt' && changes.interrupt)
                  return changes.interrupt;
                if (typeof value === 'function')
                  changes.calls?.push(`${String(group)}.${String(method)}`);
                if (group === 'session' && method === 'prompt' && changes.prompt)
                  return async (...args: unknown[]) =>
                    changes.prompt?.(await value.apply(inner, args));
                if (
                  change &&
                  method === (group === 'session' ? 'get' : 'list') &&
                  (group !== 'session' || changes.sessionGet)
                )
                  return async (...args: unknown[]) => change(await value.apply(inner, args));
                return typeof value === 'function' ? value.bind(inner) : value;
              },
            });
          },
        });
      },
    },
  } as unknown as ReturnType<typeof failingModule>;
}

describe('W4 round-six admitted catalog', () => {
  async function fixture() {
    const inference = await startSyntheticInference(() => ({ text: 'catalog-answer' }));
    servers.push(inference);
    const layout = makeRoots();
    const creds = loopback('catalog', inference.url);
    const calls: string[] = [];
    let native!: import('@opencode/client').OpenCodeClient;
    const adapter = createOpenCodeAdapter({
      loadClient: async () => {
        const module = await transformingModule({ calls });
        return {
          OpenCode: {
            make(options) {
              native = module.OpenCode.make(options);
              return native;
            },
          },
        };
      },
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const a = {
      ...acceptedRoute(creds, 'org/catalog-a'),
      id: 'a',
      modelParameters: {
        contextWindow: 32000,
        maxOutputTokens: 1024,
        inputModalities: ['text'] as const,
        reasoning: false,
      },
    };
    const b = { ...acceptedRoute(creds, 'org/catalog-b'), id: 'b' };
    const input = (
      text: string,
      preferred = a,
      allowed: readonly WorkerAdapterLlmRoute[] = [a, b]
    ) => ({
      ...turnInput(layout, creds, text, preferred.model, preferred),
      allowedLlmRoutes: allowed,
    });
    return { inference, layout, creds, calls, native: () => native, adapter, session, a, b, input };
  }

  it('r6: exposes the complete exact native catalog and selects both preferred choices on one conversation', async () => {
    const f = await fixture();
    await complete(f.session, f.input('catalog-first'));
    const handle = await f.session.nativeHandle();
    expect(handle.state).toBe('ready');
    if (handle.state !== 'ready') throw new Error('missing ready handle');
    const id = Buffer.from(handle.reference).toString().slice(3);
    const catalog = await f.native().model.list({ location: { directory: f.layout.work } });
    const models = catalog.data.filter((model) => model.providerID === OPENCODE_PROVIDER_ID);
    expect(models.map((model) => model.id).sort()).toEqual([f.a.model, f.b.model]);
    expect(models.find((model) => model.id === f.a.model)?.limit).toMatchObject({
      context: 32000,
      output: 1024,
    });
    expect(models.find((model) => model.id === f.a.model)?.capabilities).toMatchObject({
      input: ['text'],
      output: ['text'],
    });
    expect((await f.native().session.get({ sessionID: id })).model).toMatchObject({
      providerID: OPENCODE_PROVIDER_ID,
      id: f.a.model,
    });
    await complete(f.session, f.input('catalog-second', f.b));
    expect((await f.native().session.get({ sessionID: id })).model).toMatchObject({
      providerID: OPENCODE_PROVIDER_ID,
      id: f.b.model,
    });
    expect(
      Buffer.from(((await f.session.nativeHandle()) as { reference: Uint8Array }).reference)
    ).toEqual(Buffer.from(handle.reference));
    expect(requestTexts(primary(f.inference, 'catalog-second')).join(' ')).toContain(
      'catalog-first'
    );
    expect(f.calls.filter((call) => call === 'session.switchModel')).toHaveLength(2);
    // The selected native model is the wire model. No rewrite sits between them.
    expect(primary(f.inference, 'catalog-second').body.model).toBe(f.b.model);
  }, 60000);

  it('r6: refuses every pre-prompt catalog fault before native work', async () => {
    const f = await fixture();
    const faults: Array<{
      label: string;
      input: ReturnType<typeof f.input>;
      pattern: RegExp;
      requests: boolean;
    }> = [
      {
        label: 'unsupported non-preferred member',
        input: f.input('unsupported', f.a, [f.a, directRoute()]),
        pattern: /route/,
        requests: true,
      },
      {
        label: 'credential in a non-preferred catalog member',
        input: f.input('secret-member', f.a, [f.a, { ...f.b, model: f.creds.inferenceCredential }]),
        pattern: /credential/,
        requests: true,
      },
      {
        label: 'preferred route outside the exact set',
        input: f.input('outside', f.b, [f.a]),
        pattern: /preferred.*admitted/,
        requests: false,
      },
      {
        label: 'duplicate native model identities',
        input: f.input('duplicate', f.a, [f.a, { ...f.a, id: 'other' }]),
        pattern: /duplicate/,
        requests: false,
      },
    ];
    for (const fault of faults) {
      const count = f.calls.length;
      const requests = f.inference.requests.length;
      await expect(f.session.startTurn(fault.input), fault.label).rejects.toThrow(fault.pattern);
      expect(f.calls.length, fault.label).toBe(count);
      if (fault.requests) expect(f.inference.requests, fault.label).toHaveLength(requests);
    }
  }, 30000);

  for (const failure of ['catalog', 'selection'] as const)
    it(`r6: refuses unproved ${failure} before prompting`, async () => {
      const f = await fixture();
      const real = f.native();
      if (failure === 'catalog')
        real.model.list = async () => ({ location: { directory: f.layout.work }, data: [] });
      else {
        const get = real.session.get;
        real.session.get = async (input) => ({
          ...(await get(input)),
          model: { providerID: OPENCODE_PROVIDER_ID, id: 'wrong' },
        });
      }
      const count = f.inference.requests.length;
      await expect(f.session.startTurn(f.input('unproved'))).rejects.toThrow(
        failure === 'catalog' ? /catalog/ : /selection/
      );
      expect(f.inference.requests.length).toBe(count);
      expect(f.calls).not.toContain('session.prompt');
      expect(f.session.childState()).toBe('absent');
    }, 30000);

  it('r6: refuses changed admission before any native request', async () => {
    const f = await fixture();
    await complete(f.session, f.input('fixed'));
    const count = f.calls.length;
    await expect(f.session.startTurn(f.input('changed', f.a, [f.a]))).rejects.toThrow(/successor/);
    expect(f.calls.length).toBe(count);
  }, 60000);

  for (const operation of ['add', 'remove'] as const)
    it(`r6: successor exact resume after catalog ${operation}`, async () => {
      const f = await fixture();
      await complete(f.session, f.input('predecessor', f.b));
      const handle = await f.session.nativeHandle();
      if (handle.state !== 'ready') throw new Error('missing ready handle');
      await f.session.close();
      const layout = makeRootsFor(f.layout.stateRoot);
      const successor = await f.adapter.openSession(openInput(layout, f.creds, handle.reference));
      sessions.push(successor);
      expect(await successor.nativeHandle()).toEqual(handle);
      const c = { ...acceptedRoute(f.creds, 'org/catalog-c'), id: 'c' };
      const allowed = operation === 'add' ? [f.a, f.b, c] : [f.a];
      await complete(successor, {
        ...turnInput(layout, f.creds, `successor-${operation}`, f.a.model, f.a),
        allowedLlmRoutes: allowed,
      });
      expect(await successor.nativeHandle()).toEqual(handle);
      const catalog = await f.native().model.list({ location: { directory: layout.work } });
      expect(
        catalog.data
          .filter((model) => model.providerID === OPENCODE_PROVIDER_ID)
          .map((model) => model.id)
          .sort()
      ).toEqual(allowed.map((route) => route.model).sort());
      expect(requestTexts(primary(f.inference, `successor-${operation}`)).join(' ')).toContain(
        'predecessor'
      );
    }, 60000);
});

describe('W4 round-seven collection proof', () => {
  // #529 consensus ruling: these late arrivals are at the head of the descending native view.
  it('r7: fences a same-id late final before a later prompt or attachment', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference(() => ({ text: 'published-final' }));
    servers.push(inference);
    const creds = loopback('late-same-id', inference.url);
    let published = false;
    const calls: string[] = [];
    const adapter = createOpenCodeAdapter({
      loadClient: () =>
        transformingModule({
          calls,
          messages: (response) => {
            const final = response.data.find(
              (row) => row.type === 'assistant' && row.finish === 'stop'
            );
            return published && final
              ? { ...response, data: [{ ...final }, ...response.data] }
              : response;
          },
        }),
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    await complete(session, turnInput(layout, creds, 'published', 'model'));
    published = true;
    calls.length = 0;
    let outcome = 'refused';
    let attached: string | null = null;
    try {
      const result = await (
        await session.startTurn(turnInput(layout, creds, 'r7-forbidden-followup-unique', 'model'))
      ).settled;
      outcome = result.status;
      attached = result.assistantText;
    } catch {}
    expect({
      outcome,
      prompted: calls.includes('session.prompt'),
      child: session.childState(),
      attached,
    }).toEqual({ outcome: 'refused', prompted: false, child: 'absent', attached: null });
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    const count = calls.length;
    await expect(session.startTurn(turnInput(layout, creds, 'fenced', 'model'))).rejects.toThrow(
      /not running/
    );
    expect(calls.length).toBe(count);
    expect(
      inference.requests.some((request) =>
        requestTexts(request).join(' ').includes('r7-forbidden-followup-unique')
      )
    ).toBe(false);
  }, 60000);

  // #529 consensus ruling: uniqueness covers fetched current-result rows, not all prior history.
  it('r7: rejects a duplicated fetched current id in settlement', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference(() => ({ text: 'native-final' }));
    servers.push(inference);
    const creds = loopback('prior-duplicate', inference.url);
    let prompts = 0;
    const adapter = createOpenCodeAdapter({
      loadClient: () =>
        transformingModule({
          prompt: (info) => {
            prompts += 1;
            return info;
          },
          messages: (response) => {
            const final = response.data.find(
              (row) => row.type === 'assistant' && row.finish === 'stop'
            );
            return prompts === 2 && final
              ? { ...response, data: [{ ...final }, ...response.data] }
              : response;
          },
        }),
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    await complete(session, turnInput(layout, creds, 'prior', 'model'));
    const result = await (await session.startTurn(turnInput(layout, creds, 'current', 'model')))
      .settled;
    expect({
      status: result.status,
      text: result.assistantText,
      child: session.childState(),
    }).toEqual({ status: 'failed', text: null, child: 'absent' });
  }, 60000);

  // #529 consensus ruling: a duplicate spanning fetched pages must fail before anchor slicing.
  it('r7: rejects a duplicated fetched identity across native pages', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference(() => ({ text: 'page-final' }));
    servers.push(inference);
    const creds = loopback('page-duplicate', inference.url);
    let prompts = 0;
    const adapter = createOpenCodeAdapter({
      loadClient: async () => {
        const module = await transformingModule({
          prompt: (info) => {
            prompts += 1;
            return info;
          },
        });
        return {
          OpenCode: {
            make(options) {
              const client = module.OpenCode.make(options);
              const list = client.message.list;
              client.message.list = async (input) => {
                if (prompts !== 2) return list(input);
                const response = await list({ sessionID: input.sessionID, order: 'desc' });
                let page = response;
                for (let count = 0; page.cursor.next && count < 20; count += 1) {
                  page = await list({ sessionID: input.sessionID, cursor: page.cursor.next });
                  response.data.push(...page.data);
                }
                expect(page.cursor.next ?? null).toBeNull();
                const index = response.data.findIndex(
                  (row) => row.type === 'assistant' && row.finish === 'stop'
                );
                if (index < 0) return response;
                return input.cursor === 'r7-test-page'
                  ? {
                      ...response,
                      data: [response.data[index]!, ...response.data.slice(index + 1)],
                      cursor: { next: null, additive: true },
                    }
                  : {
                      ...response,
                      data: response.data.slice(0, index + 1),
                      cursor: { next: 'r7-test-page' },
                    };
              };
              return client;
            },
          },
        };
      },
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    await complete(session, turnInput(layout, creds, 'prior-page', 'model'));
    const result = await (
      await session.startTurn(turnInput(layout, creds, 'current-page', 'model'))
    ).settled;
    expect({
      status: result.status,
      text: result.assistantText,
      child: session.childState(),
    }).toEqual({ status: 'failed', text: null, child: 'absent' });
  }, 60000);

  for (const cursor of [7, [], null, 'bad'])
    it(`r7: fails malformed cursor envelope ${JSON.stringify(cursor)}`, async () => {
      const layout = makeRoots();
      const inference = await startSyntheticInference(() => ({ text: 'native-final' }));
      servers.push(inference);
      const creds = loopback('cursor-envelope', inference.url);
      const adapter = createOpenCodeAdapter({
        loadClient: () =>
          transformingModule({
            messages: (response) =>
              response.data.some((row) => row.type === 'assistant')
                ? { ...response, cursor }
                : response,
          }),
      });
      const session = await adapter.openSession(openInput(layout, creds));
      sessions.push(session);
      const result = await (await session.startTurn(turnInput(layout, creds, 'malformed', 'model')))
        .settled;
      expect({
        status: result.status,
        text: result.assistantText,
        child: session.childState(),
      }).toEqual({ status: 'failed', text: null, child: 'absent' });
    }, 60000);

  it('r7: accepts every valid additive cursor', async () => {
    const cursors = [
      {},
      { next: null },
      { next: undefined, extra: { next: 7 } },
      { next: null, previous: null, extra: 'safe' },
    ];
    const layout = makeRoots();
    const inference = await startSyntheticInference(() => ({ text: 'native-final' }));
    servers.push(inference);
    const creds = loopback('valid-envelope', inference.url);
    let cursor: (typeof cursors)[number] = cursors[0]!;
    const adapter = createOpenCodeAdapter({
      loadClient: () => transformingModule({ messages: (response) => ({ ...response, cursor }) }),
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    for (const next of cursors) {
      cursor = next;
      const label = JSON.stringify(next);
      const result = await complete(session, turnInput(layout, creds, `valid-${label}`, 'model'));
      expect(result.assistantText, label).toBe('native-final');
      expect(session.childState(), label).toBe('running');
    }
  }, 60000);

  it('r7: rejects exceptional settlement when malformed collection cannot prove stop', async () => {
    const layout = makeRoots();
    const inference = await startSyntheticInference(() => ({ text: 'native-final' }));
    servers.push(inference);
    const creds = loopback('unproved-envelope', inference.url);
    let native!: ChildProcess;
    let kill!: ChildProcess['kill'];
    const adapter = createOpenCodeAdapter({
      stopTimeoutMs: 20,
      spawnServer: (binary, args, options) => {
        native = spawn(binary, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
        kill = native.kill.bind(native);
        native.kill = () => false;
        return native;
      },
      loadClient: () =>
        transformingModule({
          messages: (response) =>
            response.data.some((row) => row.type === 'assistant')
              ? { ...response, cursor: 7 }
              : response,
        }),
    });
    const session = await adapter.openSession(openInput(layout, creds));
    sessions.push(session);
    try {
      const turn = await session.startTurn(turnInput(layout, creds, 'unproved', 'model'));
      const actual = await turn.settled.then(
        (result) => ({ result }),
        (error) => ({ error })
      );
      expect(actual).toHaveProperty('error');
      expect((actual as { error: Error }).error.message).toMatch(/cursor/);
      expect(session.childState()).toBe('unknown');
      const fenced = await session.startTurn(turnInput(layout, creds, 'fenced', 'model'));
      await expect(fenced.settled).rejects.toThrow(/not running/);
    } finally {
      native.kill = kill;
      const stopped = once(native, 'exit');
      kill('SIGKILL');
      await stopped;
    }
  }, 60000);
});

describe('W4 round-eight refused setup cleanup', () => {
  for (const stop of ['proved', 'unproved', 'forced'] as const) {
    // Withheld EOF can consume the complete preparation allowance after native open.
    // Let the Harness prove bounded cleanup before the fixture's own deadline fires.
    const fixtureTimeoutMs =
      stop === 'forced'
        ? 2 * LIFECYCLE_DEFAULTS.nativeOpenMs + LIFECYCLE_DEFAULTS.nativeStopMs
        : 60_000;
    it(
      `r8: Harness ${stop} pre-prompt cleanup preserves its release boundary`,
      async () => {
        const layout = makeRoots();
        const integration = fakeIntegration();
        const residents: WorkerResidentSession[] = [];
        let native!: ChildProcess;
        let kill!: ChildProcess['kill'];
        let prompts = 0;
        const adapter = createOpenCodeAdapter({
          // Forced cleanup needs native signal delivery time; only unproved cleanup uses a short window.
          stopTimeoutMs: stop === 'unproved' ? 30 : 2000,
          loadClient: async () => {
            if (stop === 'unproved') {
              const module = failingModule('prompt');
              const client = module.OpenCode.make({ baseUrl: 'http://127.0.0.1:9' });
              client.model.list = async () => ({ data: [] });
              client.session.prompt = async () => {
                prompts += 1;
                throw new Error('unexpected prompt');
              };
              module.OpenCode.make = () => client;
              return module;
            }
            const real = await import('@opencode/client');
            return {
              OpenCode: {
                make(options) {
                  const client = real.OpenCode.make(options);
                  client.model.list = async () => ({
                    location: { directory: '/unused' },
                    data: [],
                  });
                  const prompt = client.session.prompt;
                  client.session.prompt = async (input) => {
                    prompts += 1;
                    return prompt(input);
                  };
                  return client;
                },
              },
            };
          },
          spawnServer: (binary, args, options) => {
            if (stop === 'unproved') {
              // This fence predicate uses the existing peer; real persistence stays in the proved case.
              native = stubbornChild([]);
              native.kill = () => {
                Object.assign(native, { exitCode: 1 });
                native.stdout?.emit('end');
                native.stderr?.emit('end');
                native.emit('exit', 1, null);
                native.emit('close', 1, null);
                return true;
              };
              kill = native.kill.bind(native);
              native.kill = () => false;
              // Seed only the existing read-only handle-admission predicate, not native durability proof.
              const data = join(String(options.env.XDG_DATA_HOME), 'opencode');
              mkdirSync(data, { recursive: true });
              const db = new DatabaseSync(join(data, 'opencode.db'));
              try {
                db.exec(
                  "CREATE TABLE session_v2 (id TEXT PRIMARY KEY); INSERT INTO session_v2 VALUES ('sess-1');"
                );
              } finally {
                db.close();
              }
              return native;
            }
            native = spawn(binary, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
            kill = native.kill.bind(native);
            if (stop !== 'proved') native.stdin!.end = (() => native.stdin) as never;
            return native;
          },
        });
        const nativeRoot = join(layout.root, 'native');
        const sandboxRoot = join(layout.root, 'sandbox');
        const harness = new WorkerHarness({
          adapters: {
            opencode: {
              openSession: async (input) => {
                const resident = await adapter.openSession(input);
                residents.push(resident);
                sessions.push(resident);
                return resident;
              },
            },
          },
          environment: { PATH: process.env.PATH! },
          integration: integration.client,
          threadRootDirectory: nativeRoot,
          rootDirectory: join(layout.root, 'private'),
          sandboxRoot,
        });
        let sequence = 0;
        const send = (operation: string, body: Readonly<Record<string, unknown>>) =>
          harness.handle({
            body,
            harnessInstanceId: 'harness-r8',
            operation: operation as never,
            operationId: credential(`${layout.root}:${sequence}`),
            schemaVersion: 2,
            sequence: sequence++,
          });
        const selector = (id: string) => ({
          agentSessionId: id,
          agentSessionRuntimeBindingId: `binding-${id}`,
        });
        const open = (id: string, resume: { digest: string; locator: string } | null = null) => {
          const config = join(sandboxRoot, 'sessions', id, 'config');
          mkdirSync(config, { recursive: true });
          writeFileSync(
            join(config, 'package.json'),
            JSON.stringify({
              scope: {
                agentSessionId: id,
                threadId: 'th_00000000-0000-7912-a2a7-b0a76905d908',
                workspaceId: 'ws_00000000-0000-7533-a1af-6d78aa286488',
              },
              workspace: { root: sandboxRoot, inputs: [] },
              extensions: { openkit: { sessionWorkspace: { layout: { slots: [] } } } },
            })
          );
          return send('session.open', {
            ...selector(id),
            adapterId: 'opencode',
            agentSessionCompatibilityKey: 'a'.repeat(64),
            capabilityLoopbackCredential: credential(`capability-${id}`),
            effectiveSetupGeneration: 1,
            inferenceLoopbackCredential: credential(`inference-${id}`),
            resume,
            threadId: 'th_00000000-0000-7912-a2a7-b0a76905d908',
            workspaceId: 'ws_00000000-0000-7533-a1af-6d78aa286488',
          });
        };
        try {
          expect(await open('as_00000000-0000-72e9-8940-31943ef35325')).toMatchObject({
            disposition: 'succeeded',
            body: { nativeHandleState: 'ready' },
          });
          const reference = readFileSync(
            join(
              nativeRoot,
              'th_00000000-0000-7912-a2a7-b0a76905d908',
              'opencode',
              'agent-session-references',
              'as_00000000-0000-72e9-8940-31943ef35325'
            )
          );
          const config = join(
            sandboxRoot,
            'sessions',
            'as_00000000-0000-72e9-8940-31943ef35325',
            'config'
          );
          mkdirSync(config, { recursive: true });
          const packagePath = join(config, 'package.json');
          writeFileSync(
            packagePath,
            JSON.stringify({
              capabilities: { mode: 'disabled', routes: [] },
              control: {
                adapter: { kind: 'openkit-worker-shim', targetRuntime: 'opencode' },
                bindings: {
                  capabilities: {
                    pathPrefix: '/capabilities/',
                    tokenRef: 'runtime://openkit/capability-token',
                  },
                  inference: {
                    pathPrefix: '/inference/',
                    tokenRef: 'runtime://openkit/inference-token',
                  },
                  workerControl: {
                    pathPrefix: '/worker-control/',
                    tokenRef: 'runtime://openkit/worker-control-token',
                  },
                },
                mode: 'sandbox-integration',
              },
              credentials: { declarations: [] },
              extensions: { openkit: { turnInput: 'never-prompt-r8' } },
              llm: {
                mode: 'gateway',
                preferredLogicalModelId: 'model-r8',
                routes: [
                  {
                    credentialVisibility: 'placeholder',
                    endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
                    id: 'inference-r8',
                    model: 'model-r8',
                    providerInstanceId: 'provider-r8',
                  },
                ],
              },
              observability: { captureCoverage: { scope: 'server', value: 'off' } },
              runtime: {
                command: { argv: ['openkit-worker-shim'], workingDirectory: sandboxRoot },
              },
              scope: {
                agentSessionId: 'as_00000000-0000-72e9-8940-31943ef35325',
                threadId: 'th_00000000-0000-7912-a2a7-b0a76905d908',
                turnId: 'tu_00000000-0000-7c53-aad0-9a7bec541f99',
                workspaceId: 'ws_00000000-0000-7533-a1af-6d78aa286488',
              },
              snapshotId: 'package-r8',
              supply: { mcpServers: [] },
            })
          );
          const started = await send('turn.start', {
            ...selector('as_00000000-0000-72e9-8940-31943ef35325'),
            aepRef: packagePath,
            capabilityToken: credential('capability-turn'),
            contextPackageId: 'ctxpkg_tu_00000000-0000-7c53-aad0-9a7bec541f99',
            contextRef: join(
              sandboxRoot,
              'sessions',
              'as_00000000-0000-72e9-8940-31943ef35325',
              'context'
            ),
            deadline: '2099-01-01T00:00:00.000Z',
            inferenceToken: credential('inference-turn'),
            leaseId: 'lease-r8',
            packageSnapshotId: 'package-r8',
            threadId: 'th_00000000-0000-7912-a2a7-b0a76905d908',
            turnId: 'tu_00000000-0000-7c53-aad0-9a7bec541f99',
            turnSequence: 0,
            workerControlToken: credential('control-turn'),
            workspaceId: 'ws_00000000-0000-7533-a1af-6d78aa286488',
          });
          for (let attempt = 0; attempt < 100; attempt += 1) {
            const inspection = await send(
              'session.inspect',
              selector('as_00000000-0000-72e9-8940-31943ef35325')
            );
            const nativeWorkFinished =
              stop !== 'forced' || (await send('harness.drain', {})).body.activeTurns === 0;
            if (
              nativeWorkFinished &&
              inspection.body.state !== 'active' &&
              inspection.body.cleanupState !== 'pending'
            )
              break;
            await delay(10);
          }
          expect(prompts).toBe(0);
          if (stop === 'proved') {
            expect(started).toMatchObject({
              disposition: 'refused',
              body: {
                reasonCode: 'dependency_failed',
                startupFailure: { stage: 'native_spawn', reason: 'failed' },
              },
            });
            expect(
              (await send('session.inspect', selector('as_00000000-0000-72e9-8940-31943ef35325')))
                .body
            ).toMatchObject({
              childState: 'absent',
              cleanupState: 'clean',
            });
            expect(
              await send('session.close', selector('as_00000000-0000-72e9-8940-31943ef35325'))
            ).toMatchObject({
              disposition: 'succeeded',
              body: { state: 'closed', privateState: 'absent' },
            });
            expect(
              existsSync(join(sandboxRoot, 'sessions', 'as_00000000-0000-72e9-8940-31943ef35325'))
            ).toBe(false);
            expect(integration.calls).toContain('destroy:as_00000000-0000-72e9-8940-31943ef35325');
            expect(
              await open('as_00000000-0000-769f-a853-e982e631bc69', {
                digest: createHash('sha256').update(reference).digest('hex'),
                locator: 'as_00000000-0000-72e9-8940-31943ef35325',
              })
            ).toMatchObject({ disposition: 'succeeded', body: { nativeHandleState: 'ready' } });
            const resumed = await residents[1]!.nativeHandle();
            expect(resumed.state).toBe('ready');
            if (resumed.state === 'ready')
              expect(Buffer.from(resumed.reference)).toEqual(reference);
            expect(
              readFileSync(
                join(
                  nativeRoot,
                  'th_00000000-0000-7912-a2a7-b0a76905d908',
                  'opencode',
                  'agent-session-references',
                  'as_00000000-0000-769f-a853-e982e631bc69'
                )
              )
            ).toEqual(reference);
            expect(
              await send('session.close', selector('as_00000000-0000-769f-a853-e982e631bc69'))
            ).toMatchObject({
              disposition: 'succeeded',
            });
            expect((await send('harness.drain', {})).body).toMatchObject({
              activeTurns: 0,
              openSessions: 0,
            });
          } else {
            expect(started).toMatchObject({ disposition: 'succeeded', body: { state: 'started' } });
            expect(
              (await send('session.inspect', selector('as_00000000-0000-72e9-8940-31943ef35325')))
                .body
            ).toMatchObject({
              state: 'failed',
              cleanupState: stop === 'unproved' ? 'unknown' : 'clean',
              childState: stop === 'unproved' ? 'unknown' : 'absent',
            });
            expect(
              await send('session.close', selector('as_00000000-0000-72e9-8940-31943ef35325'))
            ).toMatchObject({
              disposition: 'refused',
              body: { reasonCode: 'cleanup_required' },
            });
            expect(
              (await send('session.inspect', selector('as_00000000-0000-72e9-8940-31943ef35325')))
                .body
            ).toMatchObject({
              cleanupState: 'unknown',
              state: 'failed',
            });
            expect((await send('harness.drain', {})).body).toMatchObject({
              activeTurns: stop === 'unproved' ? 1 : 0,
              openSessions: 1,
            });
          }
        } finally {
          if (stop === 'unproved') {
            native.kill = kill;
            const stopped = once(native, 'exit');
            kill('SIGKILL');
            await stopped;
          }
          for (const id of [
            'as_00000000-0000-72e9-8940-31943ef35325',
            'as_00000000-0000-769f-a853-e982e631bc69',
          ])
            await send('session.close', selector(id)).catch(() => undefined);
        }
      },
      fixtureTimeoutMs
    );
  }
});

/** Native producer metadata carried on the exact Request received by the loopback. */
const NATIVE_REQUEST_HEADER = 'x-openkit-test-native-request';

/** Observes native selection without changing the request body, effort, or title policy. */
function installNativeRequestProbe(layout: { root: string; work: string }): void {
  const plugin = join(layout.root, 'native-request-observer');
  mkdirSync(plugin);
  writeFileSync(join(plugin, 'package.json'), '{"type":"module"}');
  writeFileSync(
    join(plugin, 'index.js'),
    `export default {
      id: 'openkit-test-native-request',
      async setup(ctx) {
        await ctx.session.hook('http.request', async (evt) => {
          evt.request.headers.set(${JSON.stringify(NATIVE_REQUEST_HEADER)}, JSON.stringify({
            kind: evt.kind,
            variant: evt.model.variant,
          }));
        });
      },
    };`
  );
  writeFileSync(join(layout.work, 'opencode.json'), JSON.stringify({ plugins: [plugin] }));
}

/** Missing or unknown native kinds cannot exempt an actual request from the primary oracle. */
function nativeRequestMetadata(headers: CapturedInference['headers']): {
  kind: 'primary' | 'title';
  variant?: string;
} {
  const header = headers[NATIVE_REQUEST_HEADER];
  if (typeof header !== 'string') throw new Error('Native request kind is missing.');
  const metadata = JSON.parse(header) as { kind?: unknown; variant?: unknown };
  if (metadata?.kind !== 'primary' && metadata?.kind !== 'title')
    throw new Error('Native request kind is missing or unknown.');
  if (metadata.variant !== undefined && typeof metadata.variant !== 'string')
    throw new Error('Native selected variant is unknown.');
  return metadata as { kind: 'primary' | 'title'; variant?: string };
}

/** Applies AEP per-request precedence only to the native producer's explicit title selection. */
function assertNativeEffortRequests(
  requests: readonly CapturedInference[],
  expected: ReasoningEffort
): {
  primary: CapturedInference[];
  titles: number;
} {
  const primary: CapturedInference[] = [];
  let titles = 0;
  for (const request of requests) {
    const metadata = nativeRequestMetadata(request.headers);
    const effort = metadata.kind === 'primary' ? expected : 'none';
    expect(metadata.variant).toBe(effort);
    expect(request.body.reasoning_effort).toBe(effort);
    if (metadata.kind === 'primary') primary.push(request);
    else titles += 1;
  }
  expect(primary.length).toBeGreaterThan(0);
  return { primary, titles };
}

it.each([
  { fault: 'wrong primary effort', kind: 'primary', variant: 'high', effort: 'low' },
  { fault: 'wrong title effort', kind: 'title', variant: 'none', effort: 'high' },
  { fault: 'missing kind', kind: undefined, variant: 'none', effort: 'none' },
  { fault: 'unknown kind', kind: 'unknown', variant: 'none', effort: 'none' },
])('s4: rejects native effort observation with $fault', ({ kind, variant, effort }) => {
  const request: CapturedInference = {
    body: { messages: [], model: 'effort-model', reasoning_effort: effort },
    headers: { [NATIVE_REQUEST_HEADER]: JSON.stringify({ kind, variant }) },
    path: '/inference/v1/chat/completions',
  };
  const primary: CapturedInference = {
    ...request,
    body: { ...request.body, reasoning_effort: 'high' },
    headers: { [NATIVE_REQUEST_HEADER]: JSON.stringify({ kind: 'primary', variant: 'high' }) },
  };
  // A valid primary prevents an unrelated missing-primary failure from satisfying a title control.
  expect(() => assertNativeEffortRequests([primary, request], 'high')).toThrow();
});

it.each([{ levels: [] }, { levels: ['low'] }])(
  's4: delivers effort on retained native conversation and reports native selection %j',
  async ({ levels }) => {
    const inference = await startSyntheticInference(() => ({ text: 'effort-answer' }));
    servers.push(inference);
    const layout = makeRoots();
    installNativeRequestProbe(layout);
    let nativeTitles = 0;
    const creds = loopback('effort', inference.url);
    const session = await opencodeAdapter.openSession(openInput(layout, creds));
    sessions.push(session);
    const reasoning = {
      ...acceptedRoute(creds, 'effort-model'),
      reasoningEffortLevels: levels as ReasoningEffort[],
      modelParameters: {
        contextWindow: 32000,
        maxOutputTokens: 1024,
        inputModalities: ['text'] as const,
        reasoning: true,
      },
    };
    const plain = {
      ...reasoning,
      model: 'plain-model',
      id: 'plain-model',
      reasoningEffortLevels: undefined,
    };
    const input = (text: string, llmRoute: WorkerResidentTurnInput['llmRoute'] = reasoning) => ({
      ...turnInput(layout, creds, text, llmRoute.model, llmRoute),
      allowedLlmRoutes: [reasoning, plain],
    });
    const bodies = () =>
      inference.requests
        .filter(
          (request) => request.body.model === 'effort-model' || request.body.model === 'plain-model'
        )
        .map((request) => request.body);
    const level = (body: Record<string, unknown>) => body.reasoning_effort;
    let handle: Awaited<ReturnType<typeof session.nativeHandle>> | undefined;
    for (const [index, effort] of (
      ['low', 'high', undefined, 'none', 'minimal', 'medium', 'xhigh', 'max'] as const
    ).entries()) {
      // Live Gateway advertisement never resets or restricts the retained native selection.
      if (index === 2) reasoning.reasoningEffortLevels = ['minimal'];
      const before = bodies().length;
      const requestBefore = inference.requests.length;
      const admitted = input(`effort-${index}`);
      const result = await (
        await session.startTurn({
          ...admitted,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
        })
      ).settled;
      expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
      const expected = effort ?? 'high';
      expect(bodies().slice(before).length).toBeGreaterThan(0);
      expect(bodies().slice(before).map(level)).toEqual(expect.arrayContaining([expected]));
      // COORD ruling 2026-10-31: AEP per-request precedence permits the native title variant.
      const native = assertNativeEffortRequests(inference.requests.slice(requestBefore), expected);
      nativeTitles += native.titles;
      expect(native.primary.every((request) => level(request.body) === expected)).toBe(true);
      expect(result.diagnostics?.reasoningEffort).toBe(expected);

      if (handle) expect(await session.nativeHandle()).toEqual(handle);
      else handle = await session.nativeHandle();
      expect(handle.state).toBe('ready');
    }
    const before = bodies().length;
    const requestBefore = inference.requests.length;
    const result = await (
      await session.startTurn({ ...input('plain-turn', plain), reasoningEffort: 'high' })
    ).settled;
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
    expect(bodies().slice(before).length).toBeGreaterThan(0);
    expect(
      bodies()
        .slice(before)
        .every((body) => level(body) === undefined)
    ).toBe(true);
    for (const request of inference.requests.slice(requestBefore))
      nativeRequestMetadata(request.headers);
    expect(nativeTitles).toBeGreaterThan(0);
    expect(result.diagnostics?.reasoningEffortDelivery).toBe(
      'not-delivered: model has no reasoning'
    );
    expect(result.diagnostics?.reasoningEffort).toBe('unknown');
    expect(await session.nativeHandle()).toEqual(handle);
    const count = bodies().length;
    await expect(
      session.startTurn({ ...input('unknown-core'), reasoningEffort: 'ultra' as ReasoningEffort })
    ).rejects.toThrow();
    expect(bodies()).toHaveLength(count);
    const invalidRoute = { ...reasoning, reasoningEffortLevels: ['ultra'] as ReasoningEffort[] };
    await expect(
      session.startTurn({
        ...input('unknown-route'),
        llmRoute: invalidRoute,
        allowedLlmRoutes: [invalidRoute, plain],
      })
    ).rejects.toThrow();
    expect(bodies()).toHaveLength(count);
  },
  180000
);

it('s4: rejects an unproved native variant before prompting and proves cleanup', async () => {
  const inference = await startSyntheticInference(() => ({ text: 'unexpected' }));
  servers.push(inference);
  const layout = makeRoots();
  const creds = loopback('effort-proof', inference.url);
  const calls: string[] = [];
  const adapter = createOpenCodeAdapter({
    loadClient: () =>
      transformingModule({
        calls,
        sessionGet: (info) => {
          const model = info.model as Record<string, unknown> | undefined;
          return model?.variant === 'high'
            ? { ...info, model: { ...model, variant: 'low' } }
            : info;
        },
      }),
  });
  const session = await adapter.openSession(openInput(layout, creds));
  sessions.push(session);
  const route = { ...acceptedRoute(creds, 'effort-proof'), reasoningEffortLevels: [] };
  await expect(
    session.startTurn({
      ...turnInput(layout, creds, 'unproved-effort', route.model, route),
      reasoningEffort: 'high',
    })
  ).rejects.toThrow('effort selection was not proved');
  expect(inference.requests).toHaveLength(0);
  expect(calls).not.toContain('session.prompt');
  expect(session.childState()).toBe('absent');
}, 180000);
