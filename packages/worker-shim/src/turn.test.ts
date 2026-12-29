// openkit-test-platform: posix
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { PiTurnOutcomeTracker } from '../../pi-runtime-host/src/outcome.ts';
import { openActionClient } from './action-client.js';
import type {
  WorkerAdapterResult,
  WorkerResidentSession,
  WorkerResidentTurnInput,
} from './adapter-registry.js';
import { normalizeCodexAssistant, openCodexResidentSession } from './adapters/codex.js';
import { classifyDeepSeekStop, deepseekResidentAdapter } from './adapters/deepseek.js';
import { createOpenCodeAdapter, OPENCODE_PROVIDER_ID } from './adapters/opencode.js';
import { projectPiTurnSettlement } from './adapters/pi.js';
import type { SandboxIntegrationClient } from './integration-client.js';
import { emitRuntimeFact } from './runtime-capture.js';
import type { FakeChildProcess } from './test-support/fake-child-process.js';
import { isNativeSettlementUnknown, redactDiagnosticOutput, runResidentTurn } from './turn.js';

const CAUSE_CANARIES = [
  'sk-FAKE_40e1',
  '/private/customer/project/payroll.txt',
  'CONFIDENTIAL_PROMPT_CANARY',
];

describe('diagnostic output redaction', () => {
  it.each(['token', 'secret', 'password', 'api_key', 'api-key', 'api key', 'apiKey'])(
    'redacts the quoted JSON %s field value',
    (label) => {
      const input = `{"${label}":"synthetic-json-credential"}`;
      expect(redactDiagnosticOutput(input, [])).toBe(`{"${label}":"[redacted]"}`);
    }
  );

  it.each([
    ['bare colon', '$LABEL: $VALUE'],
    ['bare equals', '$LABEL=$VALUE'],
    ['compact JSON', '{"$LABEL":"$VALUE"}'],
    ['spaced JSON', '{"$LABEL": "$VALUE"}'],
    ['single-quoted object', "{'$LABEL':'$VALUE'}"],
    ['single-quoted YAML', "$LABEL: '$VALUE with spaces'"],
    ['double-quoted YAML', '$LABEL: "$VALUE with spaces"'],
    ['shell export', 'export $UPPER_LABEL=$VALUE'],
    ['single-quoted shell export', "export $UPPER_LABEL='$VALUE with spaces'"],
    ['double-quoted shell export', 'export $UPPER_LABEL="$VALUE with spaces"'],
    ['URL query', '?$LABEL=$VALUE&detail=useful-query-diagnostic'],
    ['header line', '$UPPER_LABEL: $VALUE'],
    ['escaped JSON quote', '{"$LABEL":"prefix\\"$VALUE with spaces"}'],
    ['escaped YAML quote', "$LABEL: 'prefix''$VALUE with spaces'"],
  ])('redacts %s for each existing credential label', (_syntax, template) => {
    for (const label of [
      'token',
      'secret',
      'password',
      'api_key',
      'api-key',
      'api key',
      'apiKey',
    ]) {
      for (const stream of ['stdout', 'stderr']) {
        const marker = `synthetic-${stream}-syntax-credential`;
        const fragment = template
          .replaceAll('$UPPER_LABEL', label.toUpperCase())
          .replaceAll('$LABEL', label)
          .replaceAll('$VALUE', marker);
        const output = redactDiagnosticOutput(
          `${stream}: fixture error; exit code 73\n${fragment}\nuseful diagnostic after credential`,
          []
        );
        expect(output).not.toContain(marker);
        expect(output).not.toContain('with spaces');
        expect(output).toContain(`${stream}: fixture error; exit code 73`);
        expect(output).toContain('useful diagnostic after credential');
        if (template.includes('&detail=')) {
          expect(output).toContain('&detail=useful-query-diagnostic');
        }
      }
    }
  });

  it('redacts mixed-case labels and Bearer headers without removing ordinary errors', () => {
    const output = redactDiagnosticOutput(
      'fixture error; exit code 73\nPaSsWoRd: synthetic-mixed-case\naUtHoRiZaTiOn: bEaReR synthetic-bearer\nuseful diagnostic',
      []
    );
    expect(output).not.toContain('synthetic-mixed-case');
    expect(output).not.toContain('synthetic-bearer');
    expect(output).toContain('fixture error; exit code 73');
    expect(output).toContain('useful diagnostic');

    const bareValue = redactDiagnosticOutput(
      'password: synthetic-prefix&synthetic-suffix\nfixture error; exit code 73',
      []
    );
    expect(bareValue).not.toContain('synthetic-prefix');
    expect(bareValue).not.toContain('synthetic-suffix');
    expect(bareValue).toContain('fixture error; exit code 73');
  });
});

describe('normalized Turn failure cause', () => {
  it.each([
    ...['codex', 'opencode', 'deepseek', 'pi'].flatMap((adapter) =>
      ['none', 'before', 'during', 'after', 'later'].map((requestTiming) => ({
        adapter,
        diagnostics: undefined,
        stopReason: 'interrupted',
        nativeStatus: 'interrupted' as const,
        requestTiming,
        requested: requestTiming === 'before' || requestTiming === 'later',
        expected:
          requestTiming === 'before' || requestTiming === 'later'
            ? undefined
            : 'Worker runtime stopped on its own without an OpenKit interrupt request.',
      }))
    ),
    ...['codex', 'opencode', 'deepseek'].map((adapter) => ({
      adapter,
      requestTiming: 'capture',
      requested: false,
      diagnostics: undefined,
      stopReason: 'interrupted',
      nativeStatus: 'interrupted' as const,
      expected: 'Worker runtime stopped on its own without an OpenKit interrupt request.',
    })),
    {
      adapter: 'opencode',
      requestTiming: 'collection',
      requested: false,
      diagnostics: undefined,
      stopReason: 'interrupted',
      nativeStatus: 'interrupted' as const,
      expected: 'Worker runtime stopped on its own without an OpenKit interrupt request.',
    },
    {
      adapter: 'pi-requested',
      diagnostics: undefined,
      stopReason: 'worker-interrupted',
      nativeStatus: 'interrupted' as const,
      requested: true,
      expected: undefined,
    },
    {
      adapter: 'pi-self-abort-late',
      diagnostics: undefined,
      stopReason: 'aborted',
      nativeStatus: 'failed' as const,
      expected: 'Worker runtime stopped on its own without an OpenKit interrupt request.',
    },
    {
      adapter: 'pi-self-abort',
      diagnostics: undefined,
      stopReason: 'aborted',
      nativeStatus: 'failed' as const,
      expected: 'Worker runtime stopped on its own without an OpenKit interrupt request.',
    },
    {
      diagnostics: undefined,
      stopReason: 'interrupted',
      nativeStatus: 'interrupted' as const,
      requested: true,
      expected: undefined,
    },
    {
      diagnostics: undefined,
      stopReason: 'length',
      nativeStatus: 'length' as const,
      expected: undefined,
    },
    {
      nativeError: {
        code: -32603,
        message: `Internal error: no content ${CAUSE_CANARIES.join(' ')} ${'界'.repeat(20_000)}`,
      },
      diagnostics: undefined,
      stopReason: 'prompt_failed',
      expected: 'DeepSeek prompt failed with ACP error -32603.',
    },
    {
      nativeError: {
        code: -32603,
        message: `Internal error: turn failed: model "${CAUSE_CANARIES.join(' ')} ${'界'.repeat(20_000)}" returned a completed response with no content`,
      },
      diagnostics: undefined,
      stopReason: 'prompt_failed',
      expected: 'DeepSeek model returned a completed response with no content.',
    },
    {
      diagnostics: {
        failureCause:
          'Native prompt failed: no content secret-value Authorization: Bearer unknown-secret',
      },
      stopReason: 'prompt_failed',
      expected: 'Native prompt failed: no content [redacted] Authorization: Bearer [redacted]',
    },
    { diagnostics: undefined, stopReason: 'output_limit', expected: 'output_limit' },
    {
      diagnostics: { failureCause: '   ' },
      stopReason: 'missing_terminal_outcome',
      expected: 'missing_terminal_outcome',
    },
  ])(
    'carries a sanitized cause with normalized $stopReason fallback into both terminal records ($adapter $requestTiming)',
    async (testCase) => {
      const root = mkdtempSync(join(tmpdir(), 'worker-turn-cause-'));
      const packagePath = join(root, 'package.json');
      const lineage = {
        workspaceId: 'ws_00000000-0000-78c8-b187-86e7b47012bf',
        threadId: 'th_00000000-0000-7a09-9d23-e6a0be04b0de',
        turnId: 'tu_00000000-0000-7285-81af-9881e8673872',
        launchId: 'launch_00000000-0000-7cdd-bdd1-9b4637990c65',
        packageSnapshotId: 'package-cause',
      };
      writeFileSync(
        packagePath,
        JSON.stringify({
          control: {
            adapter: { kind: 'openkit-worker-shim', targetRuntime: 'fixture' },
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
          capabilities: {
            mode: 'enabled',
            protocol: 'openkit-worker-capability-v1',
            routes: ['mcp.list-servers', 'mcp.list-tools', 'mcp.call-tool'],
          },
          extensions: {
            openkit: {
              turnInput: 'fail',
              sessionWorkspace: {
                layout: { slots: [{ kind: 'worktree', access: 'read-write', path: root }] },
              },
            },
          },
          llm: {
            mode: 'gateway',
            preferredLogicalModelId: 'model',
            routes: [
              {
                credentialVisibility: 'placeholder',
                endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
                id: 'route',
                model: 'model',
                providerInstanceId: 'provider',
              },
            ],
          },
          observability: { captureCoverage: { scope: 'server', value: 'off' } },
          runtime: { command: { argv: ['openkit-worker-shim'], workingDirectory: root } },
          scope: lineage,
          snapshotId: lineage.packageSnapshotId,
          workspace: { root, inputs: [] },
          supply: { mcpServers: [{ id: 'echo' }] },
        })
      );
      const finalStatuses: Array<{ body: { diagnostics: Record<string, string> } }> = [];
      const integration = {
        ready: Promise.resolve(),
        bindTurnRouteTokens() {},
        clearTurnRouteTokens() {},
        async drainTurn() {
          if ('requestTiming' in testCase && testCase.requestTiming === 'during')
            cancellation.abort();
          return 0;
        },
        workerControlFetch: async (url: string, init: { body: string }) => {
          if (url.endsWith('/final-status')) finalStatuses.push(JSON.parse(init.body));
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
          };
        },
      } as unknown as SandboxIntegrationClient;
      const cancellation = new AbortController();
      let settleNative!: (result: WorkerAdapterResult) => void;
      const requested = 'requested' in testCase && testCase.requested;
      const nativeStatus =
        ('nativeStatus' in testCase ? testCase.nativeStatus : undefined) ?? 'failed';
      const expectedStatus =
        nativeStatus === 'length' ? 'blocked' : requested ? 'interrupted' : 'failed';
      const diagnostics = testCase.diagnostics;
      let result: WorkerAdapterResult = {
        assistantText: null,
        status: nativeStatus,
        interruptRequested: Boolean(requested),
        stopReason: testCase.stopReason,
        ...(diagnostics ? { diagnostics } : {}),
      };
      if ('adapter' in testCase && testCase.adapter === 'codex')
        result = normalizeCodexAssistant('interrupted', ['partial'], Boolean(requested));
      if ('adapter' in testCase && testCase.adapter === 'deepseek')
        result = classifyDeepSeekStop({
          badContent: false,
          cancelRequested: Boolean(requested),
          hostEnded: false,
          overLimit: false,
          promptFailed: false,
          stopReason: 'cancelled',
          text: 'partial',
        });
      if (
        'adapter' in testCase &&
        typeof testCase.adapter === 'string' &&
        ['pi-self-abort', 'pi-self-abort-late', 'pi-requested'].includes(testCase.adapter)
      ) {
        // Feed actual host correlation and shim projection into the shared terminal publisher.
        const tracker = new PiTurnOutcomeTracker();
        const message = {
          role: 'assistant',
          provider: 'openkit-worker-inference',
          model: 'model',
          stopReason: 'aborted',
          content: [{ type: 'text', text: 'partial' }],
        };
        tracker.observe({ type: 'message_end', message });
        tracker.observe({ type: 'turn_end', message });
        tracker.observe({ type: 'agent_end', messages: [message], willRetry: false });
        tracker.observe({ type: 'agent_settled' });
        result = projectPiTurnSettlement(
          {
            turnId: lineage.turnId,
            compactionEntryIds: [],
            nativeHandle: { state: 'pending' },
            outcome: tracker.finish({
              interrupted: Boolean(requested),
              promptFailed: false,
              route: { provider: message.provider, model: message.model },
            }),
          },
          { expectedHandleText: null, secrets: [] }
        );
      }
      let native: WorkerResidentSession | undefined;
      try {
        if ('nativeError' in testCase) {
          const stateRoot = join(root, 'native');
          // Reuse an isolated native home; the boundary probe launches no process.
          mkdirSync(join(stateRoot, 'dsh-home'), { recursive: true });
          const native = (await deepseekResidentAdapter.openSession({
            launchId: lineage.launchId,
            controlRoot: join(root, 'control'),
            stateRoot,
            environment: {},
            loopback: {
              inferenceBaseUrl: 'http://127.0.0.1:9',
              inferenceCredential: 'inference-value',
              capabilityBaseUrl: 'http://127.0.0.1:9',
              capabilityCredential: 'capability-value',
            },
            resumeReference: null,
          })) as unknown as {
            promptRequestId: number;
            classifyNativeLine(line: string): string | null;
            close(): Promise<void>;
            beginTurn(): {
              promptFailed: boolean;
              settled: Promise<WorkerAdapterResult>;
              finish(stopReason: undefined, promptFailed: boolean): void;
            };
          };
          try {
            const active = native.beginTurn();
            native.promptRequestId = 7;
            native.classifyNativeLine(
              JSON.stringify({ jsonrpc: '2.0', id: 7, error: testCase.nativeError })
            );
            active.finish(undefined, active.promptFailed);
            result = await active.settled;
          } finally {
            await native.close();
          }
        }
        let turnOptions: Parameters<typeof runResidentTurn>[0] = {
          adapterId: 'fixture',
          credentialValues: ['secret-value'],
          environment: {},
          integration,
          lineage,
          onStarted() {
            if (requested || ('adapter' in testCase && testCase.adapter === 'pi-self-abort-late'))
              cancellation.abort();
            settleNative(result);
          },
          onTurnBarrier() {
            if ('requestTiming' in testCase && testCase.requestTiming === 'after')
              cancellation.abort();
          },
          packagePath,
          resident: {
            exited: new Promise<void>(() => undefined),
            childState: () => 'running',
            close: async () => undefined,
            nativeHandle: async () => ({ state: 'pending' }),
            startTurn: async () => ({
              interrupt: async () => undefined,
              settled: new Promise<WorkerAdapterResult>((resolve) => {
                settleNative = resolve;
              }),
            }),
          },
          runtimeEnvironmentNames: new Set(),
          nativeEnvironment: null,
          sessionDir: join(root, 'output'),
          signal: cancellation.signal,
          tokens: {
            controlToken: 'control-value',
            inferenceToken: 'inference-value',
            capabilityToken: 'capability-value',
          },
          turnDirectory: join(root, 'turn'),
        };
        let captureRequests = 0;
        let interruptDeliveries = 0;
        if (
          'requestTiming' in testCase &&
          ['capture', 'collection'].includes(testCase.requestTiming)
        ) {
          const opened = await captureBoundaryResident(
            testCase.adapter,
            root,
            lineage.launchId,
            testCase.requestTiming
          );
          native = opened.session;
          turnOptions = {
            ...turnOptions,
            resident: {
              ...turnOptions.resident,
              startTurn: async (input: WorkerResidentTurnInput) => {
                const active = await opened.session.startTurn({
                  ...input,
                  mcpServerIds: [],
                  runtimeCapture: {
                    ...input.runtimeCapture,
                    emit: async (record, body) => {
                      if (
                        opened.isFinalCapture({
                          kind: record.fact.kind,
                          ...(record.fact.phase === undefined ? {} : { phase: record.fact.phase }),
                          ...('reason' in record.fact && record.fact.reason !== undefined
                            ? { reason: record.fact.reason }
                            : {}),
                        })
                      ) {
                        captureRequests += 1;
                        cancellation.abort();
                      }
                      await input.runtimeCapture.emit(record, body);
                    },
                  },
                });
                return {
                  settled: active.settled,
                  interrupt: async () => {
                    interruptDeliveries += 1;
                    await active.interrupt();
                  },
                };
              },
            },
            onStarted: opened.finish,
          };
        }
        await expect(runResidentTurn(turnOptions)).resolves.toEqual({
          status: expectedStatus,
          ...('nativeError' in testCase ? { nativeEvidence: { nativeTerminal: true } } : {}),
          ...('requestTiming' in testCase &&
          ['capture', 'collection'].includes(testCase.requestTiming)
            ? { nativeEvidence: {} }
            : {}),
        });
        if (
          'requestTiming' in testCase &&
          ['capture', 'collection'].includes(testCase.requestTiming)
        ) {
          expect(captureRequests).toBeGreaterThan(0);
          expect(interruptDeliveries).toBe(1);
        }
        expect(finalStatuses).toHaveLength(1);
        expect(finalStatuses[0]?.body).toMatchObject({
          status: expectedStatus,
          stopReason: nativeStatus === 'length' ? 'length' : requested ? 'aborted' : 'error',
        });
        for (const canary of CAUSE_CANARIES) {
          expect(JSON.stringify(finalStatuses)).not.toContain(canary);
        }
        expect(finalStatuses[0]?.body.diagnostics?.failureCause).toBe(testCase.expected);
        const records = readFileSync(join(root, 'output', 'events.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(
          records.find((record) => record.event.type === 'turn.failed').event.data.diagnostics
            ?.failureCause
        ).toBe(testCase.expected);
        expect(JSON.stringify(finalStatuses)).not.toContain('secret-value');
        expect(JSON.stringify(finalStatuses)).not.toContain('unknown-secret');
        if ('requestTiming' in testCase && testCase.requestTiming === 'later') {
          const nextSignal = new AbortController();
          await expect(
            runResidentTurn({
              ...turnOptions,
              lineage: { ...lineage, turnId: 'tu_00000000-0000-757a-90ed-9c78aace6916' },
              signal: nextSignal.signal,
              onStarted() {
                settleNative({ ...result, interruptRequested: false });
              },
              onTurnBarrier() {},
              sessionDir: join(root, 'later-output'),
              turnDirectory: join(root, 'later-turn'),
            })
          ).resolves.toEqual({ status: 'failed' });
          expect(finalStatuses).toHaveLength(2);
          expect(finalStatuses[1]?.body).toMatchObject({
            status: 'failed',
            stopReason: 'error',
            diagnostics: {
              failureCause:
                'Worker runtime stopped on its own without an OpenKit interrupt request.',
            },
          });
          expect(nextSignal.signal.aborted).toBe(false);
        }
      } finally {
        await native?.close().catch(() => undefined);
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});

/** Real adapter collection paths with typed native peers; no provider or native executable is launched. */
async function captureBoundaryResident(
  adapter: string,
  root: string,
  launchId: string,
  timing: string
) {
  const stateRoot = join(root, 'native');
  mkdirSync(join(stateRoot, 'dsh-home'), { recursive: true });
  const open = {
    launchId,
    stateRoot,
    controlRoot: join(root, 'control'),
    environment: {},
    resumeReference: null,
    loopback: {
      inferenceBaseUrl: 'http://127.0.0.1:9',
      inferenceCredential: 'inference-value',
      capabilityBaseUrl: 'http://127.0.0.1:9',
      capabilityCredential: 'capability-value',
    },
  };
  if (adapter === 'deepseek') {
    const session = await deepseekResidentAdapter.openSession(open);
    const boundary = session as unknown as {
      sessionId: string;
      beginTurn(input: WorkerResidentTurnInput): {
        settled: Promise<WorkerAdapterResult>;
        finish(reason: string, failed: boolean): void;
      };
      interrupt(active: unknown): Promise<void>;
    };
    boundary.sessionId = 'native-session';
    let active: ReturnType<typeof boundary.beginTurn>;
    session.startTurn = async (input) => {
      active = boundary.beginTurn(input);
      return { settled: active.settled, interrupt: () => boundary.interrupt(active) };
    };
    return {
      session,
      finish: () => active.finish('cancelled', false),
      isFinalCapture: (fact: { kind: string; phase?: string; reason?: string }) =>
        fact.kind === 'assistant' && fact.phase === 'interrupted',
    };
  }
  const child = new EventEmitter() as FakeChildProcess;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 424242;
  child.kill = () => {
    child.exitCode = 0;
    child.emit('exit', 0, null);
    child.stdout.end();
    child.stderr.end();
    child.emit('close', 0, null);
    return true;
  };
  if (adapter === 'codex') {
    const threadId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    child.stdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const request = JSON.parse(line);
        if (request.id === undefined) continue;
        const result =
          request.method === 'config/read'
            ? { config: { mcp_servers: {} } }
            : request.method === 'thread/start'
              ? { thread: { id: threadId } }
              : request.method === 'turn/start'
                ? { turn: { id: 'native-turn', status: 'inProgress', items: [] } }
                : {};
        child.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
      }
    });
    const session = await openCodexResidentSession(open, {
      spawnProcess: () => child,
      stopGraceMs: 10,
    });
    return {
      session,
      finish: () => {
        child.stdout.write(
          `${JSON.stringify({
            method: 'turn/completed',
            params: { threadId, turn: { id: 'native-turn', status: 'interrupted', items: [] } },
          })}\n`
        );
      },
      isFinalCapture: (fact: { kind: string; reason?: string }) =>
        fact.kind === 'coverage' && fact.reason === 'source-missing',
    };
  }
  child.stdin.once('finish', () => child.kill());
  let prompted = false;
  let selectedModel = 'model';
  const client = {
    agent: { get: async () => ({ data: { permissions: [] } }) },
    config: { get: async () => [] },
    debug: { location: { evict: async () => undefined } },
    location: { reload: async () => undefined },
    model: {
      list: async () => ({
        data: [{ id: 'model', providerID: OPENCODE_PROVIDER_ID, enabled: true }],
      }),
    },
    experimental: {
      mcp: { add: async () => undefined },
      session: { wait: async () => undefined },
    },
    mcp: {
      list: async () => ({ data: [] }),
      remove: async () => undefined,
    },
    message: {
      list: async (input: { order?: 'asc' | 'desc' }) => {
        const data = prompted
          ? [
              { id: 'native-user', type: 'user' },
              ...(timing === 'collection'
                ? [
                    {
                      id: 'native-answer',
                      type: 'assistant',
                      finish: 'error',
                      content: [{ type: 'text', text: 'partial' }],
                    },
                  ]
                : []),
              { id: 'native-idle', type: 'idle', outcome: 'interrupted' },
            ]
          : [];
        return { cursor: {}, data: input.order === 'desc' ? data.reverse() : data };
      },
    },
    permission: { list: async () => [] },
    session: {
      update: async () => undefined,
      create: async () => ({ id: 'native-session' }),
      form: { list: async () => [] },
      get: async () => ({
        id: 'native-session',
        model: { id: selectedModel, providerID: OPENCODE_PROVIDER_ID },
        time: prompted ? { idle: Number.MAX_SAFE_INTEGER } : {},
        ...(prompted ? { outcome: 'interrupted' } : {}),
      }),
      switchModel: async (input: { model: { id: string } }) => {
        selectedModel = input.model.id;
      },
      interrupt: async () => ({ interrupted: true }),
      move: async () => undefined,
      prompt: async () => {
        prompted = true;
        return { id: 'native-user' };
      },
    },
  };
  const module = { OpenCode: { make: () => client } } as unknown as Awaited<
    ReturnType<NonNullable<NonNullable<Parameters<typeof createOpenCodeAdapter>[0]>['loadClient']>>
  >;
  const session = await createOpenCodeAdapter({
    loadClient: async () => module,
    resolveBinary: () => '/unused',
    spawnServer: () => {
      setTimeout(() => child.stdout.write('server listening on http://127.0.0.1:9\n'), 0);
      return child;
    },
    stopTimeoutMs: 10,
  }).openSession(open);
  return {
    session,
    finish() {},
    isFinalCapture: (fact: { kind: string; phase?: string }) =>
      timing === 'collection'
        ? fact.kind === 'assistant' && fact.phase === 'failed'
        : fact.kind === 'origin' && fact.phase === 'interrupted',
  };
}

/** Runs the existing AEP reader and real observation writer; the resident records only its supplied admission. */
async function e8Admission(bound: unknown, value: 'on' | 'off' = 'on', publishNative = false) {
  const root = mkdtempSync(join(tmpdir(), 'ret-e8-'));
  const lineage = {
    workspaceId: 'ws_00000000-0000-78c8-b187-86e7b47012bf',
    threadId: 'th_00000000-0000-7a09-9d23-e6a0be04b0de',
    turnId: 'tu_00000000-0000-7285-81af-9881e8673872',
    launchId: 'launch_00000000-0000-7cdd-bdd1-9b4637990c65',
    packageSnapshotId: 'e8-package',
  };
  const packagePath = join(root, 'package.json');
  writeFileSync(
    packagePath,
    JSON.stringify({
      control: {
        adapter: { kind: 'openkit-worker-shim', targetRuntime: 'pi' },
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
      llm: {
        mode: 'gateway',
        preferredLogicalModelId: 'model',
        routes: [
          {
            id: 'route',
            model: 'model',
            providerInstanceId: 'provider',
            credentialVisibility: 'placeholder',
            endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
          },
        ],
      },
      observability: {
        captureCoverage: { scope: 'workspace', value },
        evidence: bound === undefined ? {} : { nativeLogMaxBytes: bound },
      },
      agent: { runtimeKind: 'pi', runtimeVersion: 'authored-label-not-measured' },
      runtime: {
        image: { kind: 'reference', ref: 'fixture:authored-tag', pullPolicy: 'never' },
        command: { argv: ['openkit-worker-shim'], workingDirectory: root },
      },
      extensions: { openkit: { turnInput: 'E8 admission' } },
      scope: lineage,
    })
  );
  let capture: WorkerResidentTurnInput['runtimeCapture'] | undefined;
  const transmitted: Array<{ event: { type: string; data: unknown } }> = [];
  try {
    const result = await runResidentTurn({
      adapterId: 'pi',
      packagePath,
      lineage,
      sessionDir: join(root, 'capture'),
      turnDirectory: join(root, 'turn'),
      credentialValues: [],
      environment: {},
      nativeEnvironment: null,
      runtimeEnvironmentNames: new Set(),
      signal: new AbortController().signal,
      tokens: {
        capabilityToken: 'capability-value',
        controlToken: 'control-value',
        inferenceToken: 'inference-value',
      },
      onStarted() {},
      onTurnBarrier() {},
      integration: {
        ready: Promise.resolve(),
        bindTurnRouteTokens() {},
        clearTurnRouteTokens() {},
        async drainTurn() {
          return 0;
        },
      } as unknown as SandboxIntegrationClient,
      fetch: async (url, init) => {
        if (String(url).endsWith('/events/append'))
          transmitted.push(JSON.parse(String(init?.body)).record);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
        };
      },
      resident: {
        exited: new Promise<void>(() => undefined),
        childState: () => 'running',
        close: async () => undefined,
        nativeHandle: async () => ({ state: 'pending' }),
        startTurn: async (input) => {
          capture = input.runtimeCapture;
          if (publishNative)
            await emitRuntimeFact(
              input.runtimeCapture,
              { sourceRef: 'e8-native', sourceSequence: 0 },
              {
                kind: 'runtime-log',
                runtimeOriginRef: null,
                coverage: 'collecting',
                native: {
                  harness: 'pi',
                  authoredVersion: 'authored-label-not-measured',
                  measuredVersion: null,
                  imageDigest: null,
                  format: 'application/octet-stream',
                  preLaunchWatermark: 0,
                  range: { start: 0, end: 2 },
                  observedBytes: 2,
                  retainedBytes: 2,
                  omittedBytes: 0,
                  sourceEnded: false,
                  logSource: 'stderr',
                },
              },
              {
                bytes: Buffer.from('ok'),
                mediaType: 'application/octet-stream',
                boundary: 'native-content-v1',
              } as Parameters<typeof emitRuntimeFact>[3]
            );
          return {
            interrupt: async () => undefined,
            settled: Promise.resolve({
              assistantText: null,
              status: 'completed',
              stopReason: 'completed',
            }),
          };
        },
      },
    });
    return { result, capture, transmitted };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// RET Native Transcripts And Runtime Logs: pass the selected immutable bound and authored provenance, never measured identity.
it('RET E8 supplies the selected AEP bound and authored version without manufacturing measured identity', async () => {
  const f = await e8Admission(7);
  expect(f.result).toEqual({ status: 'completed' });
  expect(f.capture).toMatchObject({
    nativeLogMaxBytes: 7,
    authoredVersion: 'authored-label-not-measured',
  });
  expect(f.capture?.captureCoverage).toEqual({ scope: 'workspace', value: 'on' });
  expect((f.capture as unknown as { measuredVersion?: unknown }).measuredVersion ?? null).toBe(
    null
  );
  expect((f.capture as unknown as { imageDigest?: unknown }).imageDigest ?? null).toBe(null);
  const off = await e8Admission(7, 'off');
  expect(off.capture?.captureCoverage).toEqual({ scope: 'workspace', value: 'off' });
  expect(off.capture).toMatchObject({ nativeLogMaxBytes: 7 });
});

// RET Native Transcripts And Runtime Logs: missing or invalid historical authority refuses native content.
it.each([undefined, 0])(
  'RET E8 refuses native publication for selected bound %s',
  async (bound) => {
    const f = await e8Admission(bound, 'on', true);
    expect(
      f.transmitted.filter((record) => record.event.type === 'observation.content.chunk')
    ).toHaveLength(0);
    expect(
      f.transmitted.some(
        (record) =>
          record.event.type === 'observation.recorded' &&
          (record.event.data as { content: { state: string } }).content.state === 'unavailable'
      )
    ).toBe(true);
  }
);

// Anchors: docs/core/fault-tolerance.md#release-by-proof, docs/core/sandbox.md#draining
it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  'W7 retains turnDirectory on unproved native settlement stop and removes it only when stopProved=%s, Action close rejects=%s',
  async (stopProved, closeFails) => {
    const root = mkdtempSync(join(tmpdir(), 'turn-w7-quiescence-'));
    const turnDir = join(root, 'turn-slot');
    mkdirSync(turnDir, { recursive: true });
    writeFileSync(join(turnDir, 'active-child-artifact.txt'), 'still-writing');
    const lineage = {
      workspaceId: 'ws_00000000-0000-7ac9-b7d9-236a01857edc',
      threadId: 'th_00000000-0000-730e-88b8-d76794f39a2f',
      turnId: 'tu_00000000-0000-7e49-8268-e35715b55d0c',
      launchId: 'launch_00000000-0000-75b0-a387-3019b80ed6d1',
      packageSnapshotId: 'pkg_w7',
    };
    const packagePath = join(root, 'package.json');
    writeFileSync(
      packagePath,
      JSON.stringify({
        control: {
          adapter: { kind: 'openkit-worker-shim', targetRuntime: 'pi' },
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
        llm: {
          mode: 'gateway',
          preferredLogicalModelId: 'model',
          routes: [
            {
              id: 'route',
              model: 'model',
              providerInstanceId: 'provider',
              credentialVisibility: 'placeholder',
              endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
            },
          ],
        },
        observability: {
          captureCoverage: { scope: 'workspace', value: 'off' },
          evidence: {},
        },
        agent: { runtimeKind: 'pi', runtimeVersion: 'authored' },
        runtime: {
          image: { kind: 'reference', ref: 'fixture:tag', pullPolicy: 'never' },
          command: { argv: ['openkit-worker-shim'], workingDirectory: root },
        },
        extensions: { openkit: { turnInput: 'w7 check' } },
        scope: lineage,
      })
    );
    const signal = new AbortController().signal;
    const listener = closeFails
      ? await openActionClient({ root, signal }, 1024, async () => ({
          outcome: 'success',
          result: {},
        }))
      : undefined;
    let caught: unknown;
    try {
      await runResidentTurn({
        adapterId: 'pi',
        packagePath,
        lineage,
        sessionDir: join(root, 'capture'),
        turnDirectory: turnDir,
        credentialValues: [],
        environment: {},
        nativeEnvironment: null,
        runtimeEnvironmentNames: new Set(),
        signal,
        tokens: {
          capabilityToken: 'capability-value',
          controlToken: 'control-value',
          inferenceToken: 'inference-value',
        },
        onStarted() {},
        onTurnBarrier() {},
        integration: {
          ready: Promise.resolve(),
          bindTurnRouteTokens() {},
          async clearTurnRouteTokens() {
            if (!listener) return;
            await listener.close();
            throw new Error('Action listener cleanup unproved');
          },
          async drainTurn() {
            return 0;
          },
        } as unknown as SandboxIntegrationClient,
        fetch: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
        }),
        resident: {
          exited: new Promise<void>(() => undefined),
          childState: () => 'unknown',
          close: async () => undefined,
          nativeHandle: async () => ({ state: 'unknown' }),
          startTurn: async () => {
            const settled = Promise.reject(new Error('native settlement lost'));
            settled.catch(() => undefined);
            return {
              interrupt: async () => {
                if (!stopProved) throw new Error('native stop unproved');
              },
              settled,
            };
          },
        },
      });
    } catch (error) {
      caught = error;
    }
    try {
      expect(caught).toBeInstanceOf(Error);
      expect(isNativeSettlementUnknown(caught)).toBe(!stopProved);
      if (closeFails) {
        const native = { message: 'native settlement lost' };
        expect(caught).toMatchObject({
          name: 'TurnRouteCleanupError',
          cause: stopProved ? native : { name: 'NativeSettlementUnknownError', cause: native },
          cleanupError: { message: 'Action listener cleanup unproved' },
        });
      }
      if (stopProved) {
        expect(() => readFileSync(join(turnDir, 'active-child-artifact.txt'), 'utf8')).toThrow();
      } else {
        expect(readFileSync(join(turnDir, 'active-child-artifact.txt'), 'utf8')).toBe(
          'still-writing'
        );
      }
    } finally {
      await listener?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
