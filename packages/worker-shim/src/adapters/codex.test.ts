// openkit-test-platform: posix

import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { type Duplex, PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { AgentEnvironmentLlmSchema } from '@openkit/config-schema';
import type { ReasoningEffort } from '@openkit/protocol';
import { WorkerErrorEnvelopeSchema, workerTurnCapturePaths } from '@openkit/worker-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OpenAICompatibleResponsesRequest } from '../../../../apps/nanocore/src/llm/openai-compatible-client.js';
import {
  createDefaultPiAiGatewayModels,
  PiAiGatewayClient,
} from '../../../../apps/nanocore/src/llm/pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from '../../../../apps/nanocore/src/llm/provider-dispatcher.js';
import type { ResolvedLLMProviderConfig } from '../../../../apps/nanocore/src/providers/llm-config.js';
import type {
  WorkerAdapterLlmRoute,
  WorkerHostManagedLogin,
  WorkerResidentOpenInput,
  WorkerResidentSession,
  WorkerResidentTurnInput,
} from '../adapter-registry.js';
import { CodexRuntimeCapture } from '../codex-runtime-capture.js';
import type { SandboxIntegrationClient } from '../integration-client.js';
import { LIFECYCLE_DEFAULTS, LifecycleDeadline } from '../lifecycle-deadline.js';
import { readNeutralWorkerIdentity } from '../neutral-worker-identity.js';
import type { RuntimeCaptureInput } from '../runtime-capture.js';
import { runResidentTurn } from '../turn.js';
import {
  CODEX_PRODUCTION_BINARY,
  CODEX_RESULT_MAX_BYTES,
  type CodexStoppableChild,
  codexChildEnvironment,
  codexLaunchArguments,
  confirmCodexChildStopped,
  createCodexResidentAdapter,
  normalizeCodexAssistant,
  openCodexResidentSession,
  surfaceUnprovedCodexTurn,
} from './codex.js';
import { CodexAppServer, codexPermissionResponse, redactDiagnostic } from './codex-app-server.js';
import { codexInferenceRuntimeHintMapping } from './codex-inference-runtime-hint.js';
import { readCodexCloseRollout } from './codex-retaining-close.js';

const INFERENCE_SECRET = 'codex-test-inference-secret';
const CAPABILITY_SECRET = 'codex-test-capability-secret';
const require = createRequire(import.meta.url);
const packageJson = require.resolve('@openai/codex/package.json');
const platform = `${process.platform}-${process.arch}`;
const vendorTriples: Record<string, string> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'win32-x64': 'x86_64-pc-windows-msvc',
};
const triple = vendorTriples[platform];
if (!triple) throw new Error(`Unsupported Codex test platform ${platform}`);
const vendorPackage = createRequire(packageJson).resolve(
  `@openai/codex-${process.platform === 'win32' ? 'win32' : process.platform}-${process.arch}/package.json`
);
const codexWriteFault = vi.hoisted(() => ({ failConfig: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async (
      path: Parameters<typeof actual.writeFile>[0],
      data: Parameters<typeof actual.writeFile>[1],
      options?: Parameters<typeof actual.writeFile>[2]
    ) => {
      if (codexWriteFault.failConfig && String(path).endsWith(`${sep}config.toml`)) {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      return actual.writeFile(path, data, options);
    },
  };
});

const vendorBinary = join(
  vendorPackage,
  '..',
  'vendor',
  triple,
  'bin',
  process.platform === 'win32' ? 'codex.exe' : 'codex'
);
const testAdapter = createCodexResidentAdapter({ binaryPath: vendorBinary });
const sessions: WorkerResidentSession[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  codexWriteFault.failConfig = false;
  await Promise.all(sessions.splice(0).map((session) => session.close().catch(() => undefined)));
  await Promise.all(closers.splice(0).map((close) => close()));
});

describe('Codex App Server adapter', () => {
  // Owner: Host-Managed Subscription Login. These callbacks are only the adapter's
  // caller-side protocol fixture; real Core consent/authorization is a separate subject.
  it('activates and answers a real native refresh without an auth-file write-back', async () => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const accountId = 'synthetic-host-managed-account';
    const token = () =>
      [
        Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url'),
        Buffer.from(
          JSON.stringify({
            sub: 'synthetic-host-managed-user',
            exp: 4_102_444_800,
            'https://api.openai.com/auth': {
              chatgpt_account_id: accountId,
              chatgpt_user_id: 'synthetic-host-managed-user',
              chatgpt_plan_type: 'plus',
            },
            nonce: randomBytes(16).toString('hex'),
          })
        ).toString('base64url'),
        'synthetic-signature',
      ].join('.');
    const access = [token(), token()];
    const reasons: string[] = [];
    const completed: Array<{ receiptId: string; materialGeneration: number }> = [];
    let requestsBeforeCompletion = 0;
    let oldTokenRequests = 0;
    let currentTokenRequests = 0;
    let matchedAccount = true;
    const upgradedSockets = new Set<Duplex>();
    const peer = createServer(async (request, response) => {
      if (request.method === 'POST' && request.url?.includes('responses')) {
        await readBody(request);
        if (completed.length === 0) requestsBeforeCompletion += 1;
        matchedAccount &&= request.headers['chatgpt-account-id'] === accountId;
        if (request.headers.authorization === `Bearer ${access[0]}`) {
          oldTokenRequests += 1;
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({ error: { code: 'token_expired', message: 'Synthetic token expiry.' } })
          );
          return;
        }
        if (request.headers.authorization !== `Bearer ${access[1]}`) {
          response.writeHead(403);
          response.end();
          return;
        }
        currentTokenRequests += 1;
        const item = {
          id: 'msg_host_managed',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [
            { type: 'output_text', text: 'Synthetic native Login reply.', annotations: [] },
          ],
        };
        const payload = {
          id: 'resp_host_managed',
          status: 'completed',
          output: [item],
          usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
        };
        const events = [
          {
            type: 'response.created',
            response: { id: payload.id, status: 'in_progress', output: [] },
          },
          { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
          {
            type: 'response.output_text.delta',
            output_index: 0,
            content_index: 0,
            delta: 'Synthetic native Login reply.',
          },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: payload },
        ];
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
        );
        return;
      }
      // This external peer never supplies a fake native RPC or an account quota fact.
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{}');
    });
    // The pin owns the HTTP fallback after this real WebSocket transport refusal.
    peer.on('upgrade', (_request, socket) => {
      upgradedSockets.add(socket);
      socket.once('error', () => socket.destroy());
      socket.once('close', () => upgradedSockets.delete(socket));
      socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
    await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', resolve));
    closers.push(async () => {
      await Promise.all(
        [...upgradedSockets].map(
          (socket) =>
            new Promise<void>((resolve, reject) => {
              const timeout = setTimeout(
                () => reject(new Error('Synthetic Upgrade socket did not close.')),
                1_000
              );
              socket.once('close', () => {
                clearTimeout(timeout);
                resolve();
              });
              socket.destroy();
            })
        )
      );
      await new Promise<void>((resolve, reject) => {
        peer.closeAllConnections();
        peer.close((error) => (error ? reject(error) : resolve()));
      });
    });
    const address = peer.address();
    if (!address || typeof address === 'string')
      throw new Error('Synthetic native peer did not bind.');
    // Retained bytes are preserved; the explicit factory override owns fixture transport.
    const config = `chatgpt_base_url = "http://127.0.0.1:${address.port}"\n[features]\nresponses_websockets = false\nresponses_websockets_v2 = false\n`;
    await writeFile(join(roots.state, 'config.toml'), config);
    const retainedAuth = JSON.stringify({ OPENAI_API_KEY: 'synthetic-unrelated-retained-auth' });
    await writeFile(join(roots.state, 'auth.json'), retainedAuth);
    const observations: unknown[] = [];
    const callbacks = {
      acquire: async (reason: 'activate' | 'refresh') => {
        reasons.push(reason);
        const index = reason === 'activate' ? 0 : 1;
        return {
          accessToken: access[index]!,
          accountId,
          planType: 'plus' as const,
          receiptId: `synthetic-existing-binding-receipt-${index + 1}`,
          materialGeneration: index + 1,
        };
      },
      complete: async (value: { receiptId: string; materialGeneration: number }) => {
        completed.push({ ...value });
      },
      observe: async (_value: unknown) => {},
    };
    const opened = { ...openInput(roots), hostManagedLogin: callbacks };
    const loginAdapter = createCodexResidentAdapter({
      binaryPath: vendorBinary,
      nativeLoginTransportBaseUrl: `http://127.0.0.1:${address.port}`,
    });
    const native = await loginAdapter.openSession(opened);
    sessions.push(native);
    expect(reasons).toEqual([]);
    // The existing typed boundary has not yet admitted the coordinated closed enum.
    // Keep the exact runtime-token intent; do not substitute an older visibility.
    const [nativeRoute] = AgentEnvironmentLlmSchema.parse({
      mode: 'harness',
      preferredLogicalModelId: 'subscription-reasoning',
      routes: [
        {
          id: 'subscription-reasoning',
          model: 'gpt-5.1-codex',
          providerInstanceId: 'codex-native-metadata',
          credentialVisibility: 'runtime-token',
          endpoint: {
            kind: 'openai-compatible',
            workerBaseUrl: 'https://chatgpt.com/backend-api',
          },
          modelParameters: {
            contextWindow: 128_000,
            maxOutputTokens: 16_000,
            inputModalities: ['text', 'image'],
            reasoning: true,
          },
        },
      ],
    }).routes;
    if (!nativeRoute) throw new Error('The harness Login fixture requires its existing route.');
    const input = {
      ...turnInput(roots, [], 'Reply using the synthetic host-managed Login.', observations),
      llmRoute: nativeRoute,
      allowedLlmRoutes: [nativeRoute],
    };
    // Normalize any native error before assertion output; it can contain private protocol data.
    const status = await native
      .startTurn(input)
      .then(
        async (turn) => (await turn.settled).status,
        () => 'start-refused'
      )
      .catch(() => 'settlement-refused');
    expect(status).toBe('completed');
    expect(reasons).toEqual(['activate', 'refresh']);
    expect(completed).toEqual([
      { receiptId: 'synthetic-existing-binding-receipt-1', materialGeneration: 1 },
      { receiptId: 'synthetic-existing-binding-receipt-2', materialGeneration: 2 },
    ]);
    expect(oldTokenRequests).toBeGreaterThan(0);
    expect(currentTokenRequests).toBeGreaterThan(0);
    expect(matchedAccount).toBe(true);
    expect(requestsBeforeCompletion).toBe(0);
    expect(await readFile(join(roots.state, 'auth.json'), 'utf8')).toBe(retainedAuth);
    expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(config);
    const evidence = JSON.stringify(observations);
    expect(access.some((value) => evidence.includes(value))).toBe(false);
    expect(evidence.includes(accountId)).toBe(false);

    // Capture the exact Thread handle while the resident is still live.
    const handle = await native.nativeHandle();
    await expect(native.close()).resolves.toBeUndefined();
    expect(native.nativeEvidence?.()).toMatchObject({
      nativeTerminal: true,
      processExited: true,
      pipesDrained: true,
      persistencePreservingClose: true,
    });

    // Only the associated rollout in this fixture's fresh native home is eligible.
    // Reuse the native byte bound and expose only whether the accounting frame exists.
    const usageRetained = await (async () => {
      if (handle.state !== 'ready') return false;
      const threadId = new TextDecoder('utf-8', { fatal: true }).decode(handle.reference);
      const sessionRoot = join(await realpath(roots.base), 'state', 'sessions');
      if ((await realpath(sessionRoot)) !== sessionRoot) return false;
      const [rollout, other] = (await walk(sessionRoot)).filter((path) => {
        const name = basename(path);
        return (
          name.startsWith('rollout-') &&
          name.endsWith('.jsonl') &&
          (name.endsWith(`-${threadId}.jsonl`) || name.includes(`-${threadId}_`))
        );
      });
      if (!rollout || other || !(await fs.lstat(rollout)).isFile()) return false;
      const bytes = await readCodexCloseRollout(rollout, threadId);
      return bytes
        .toString('utf8')
        .trimEnd()
        .split('\n')
        .some((line) => JSON.parse(line)?.type === 'token_usage_record');
    })().catch(() => false);
    expect(usageRetained, 'Exact retained native rollout has a usage accounting frame').toBe(true);
  }, 60_000);

  // The peer models only native stdio. The real adapter owns activation and quota attribution.
  it.each([
    { account: 'matching', matchesAccount: true },
    { account: 'foreign', matchesAccount: false },
  ])(
    'reads quota after private Login completion and admits only current account evidence: $account',
    async ({ matchesAccount }) => {
      const roots = await tempRoots();
      closers.push(() => rm(roots.base, { recursive: true, force: true }));
      const accountId = 'synthetic-current-quota-account';
      const receipt = { receiptId: 'synthetic-quota-receipt', materialGeneration: 7 };
      const enteredCompletion = Promise.withResolvers<void>();
      const releaseCompletion = Promise.withResolvers<void>();
      const reasons: string[] = [];
      const completions: Array<Parameters<WorkerHostManagedLogin['complete']>[0]> = [];
      const observations: Array<Parameters<WorkerHostManagedLogin['observe']>[0]> = [];
      let completionAcknowledged = false;
      let observationsBeforeCompletion = 0;
      const callbacks: WorkerHostManagedLogin = {
        acquire: async (reason) => {
          reasons.push(reason);
          return { ...receipt, accountId, accessToken: 'synthetic-quota-access', planType: 'plus' };
        },
        complete: async (value) => {
          completions.push(value);
          enteredCompletion.resolve();
          await releaseCompletion.promise;
          completionAcknowledged = true;
        },
        observe: async (value) => {
          if (!completionAcknowledged) observationsBeforeCompletion++;
          observations.push(value);
        },
      };
      const methods: string[] = [];
      const readMethod = 'account/rateLimits/read';
      const reads: Array<{ completionAcknowledged: boolean }> = [];
      const rateLimits = {
        limitId: 'codex',
        primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: null },
      };
      const child = controlledPeer(undefined, undefined, NATIVE_THREAD, {
        answerRequest: (method) => {
          methods.push(method);
          if (method === 'account/login/start') return { type: 'chatgptAuthTokens' };
          if (method === readMethod) {
            reads.push({ completionAcknowledged });
            // The foreign row injects a positive read from another account at the native boundary.
            return {
              accountId: matchesAccount ? accountId : 'synthetic-foreign-quota-account',
              ordinaryUsageAllowed: true,
              rateLimits,
              rateLimitsByLimitId: { codex: rateLimits },
            };
          }
          return undefined;
        },
      });
      const nativeRoute: WorkerAdapterLlmRoute = {
        ...route('gpt-5.1-codex'),
        credentialVisibility: 'runtime-token',
        endpoint: { kind: 'openai-compatible', workerBaseUrl: 'https://chatgpt.com/backend-api' },
        modelParameters: {
          contextWindow: 128_000,
          maxOutputTokens: 16_000,
          inputModalities: ['text', 'image'],
          reasoning: true,
        },
      };

      try {
        const session = await openCodexResidentSession(
          { ...openInput(roots), hostManagedLogin: callbacks },
          { spawnProcess: () => child }
        );
        sessions.push(session);
        const started = session
          .startTurn({
            ...turnInput(roots, []),
            llmRoute: nativeRoute,
            allowedLlmRoutes: [nativeRoute],
          })
          .catch(() => null);
        const reachedCompletion = await Promise.race([
          enteredCompletion.promise.then(() => true),
          started.then(() => false),
        ]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        releaseCompletion.resolve();

        const turn = await started;
        if (!turn) throw new Error('The synthetic native Turn was refused.');
        const status = turn.settled.then(
          (result) => result.status,
          () => 'settlement-refused'
        );
        // The controlled peer replies on the same pipe; let its continuations run while the Turn is live.
        await new Promise<void>((resolve) => setImmediate(resolve));
        const readsAtUse = [...reads];
        const observationsAtUse = [...observations];
        child.stdout.write(terminalFrame());

        expect(await status).toBe('completed');
        expect(reachedCompletion).toBe(true);
        expect(reasons).toStrictEqual(['activate']);
        expect(methods).toContain('account/login/start');
        expect(completions).toStrictEqual([receipt]);
        expect(methods).toContain('turn/start');
        expect(observationsBeforeCompletion).toBe(0);
        // The Vault owner calls for one bounded read at use, with no polling or update in this fixture.
        expect(readsAtUse).toStrictEqual([{ completionAcknowledged: true }]);
        expect(reads).toStrictEqual(readsAtUse);
        expect(observations).toStrictEqual(observationsAtUse);
        if (matchesAccount) {
          expect(observationsAtUse).toStrictEqual([
            {
              ...receipt,
              observation: {
                state: 'available',
                windows: [
                  { kind: 'primary', usedPercent: 23, durationMinutes: 300, resetsAt: null },
                ],
                source: 'native-read',
              },
            },
          ]);
        } else {
          // A foreign native response can include windows but cannot supply any current-account fact.
          expect(observationsAtUse.length).toBeLessThanOrEqual(1);
          for (const report of observationsAtUse) {
            expect(report).toStrictEqual({
              ...receipt,
              observation: { state: 'unknown', windows: [], source: 'native-read' },
            });
          }
        }
      } finally {
        releaseCompletion.resolve();
        child.exitCode = 0;
        child.emit('exit', 0, null);
        child.stdout.end();
        child.stderr.end();
      }
    }
  );

  it.each([
    { control: 'explicit denial', permission: false, state: 'exhausted' },
    { control: 'unknown permission', permission: null, state: 'unknown' },
    { control: 'superseded receipt', permission: true, state: 'available' },
  ] as const)(
    'uses native quota updates only to trigger a current read: $control',
    async ({ permission, state }) => {
      const roots = await tempRoots();
      closers.push(() => rm(roots.base, { recursive: true, force: true }));
      const accountId = 'synthetic-quota-control-account';
      const receipt = { receiptId: 'synthetic-quota-control-initial', materialGeneration: 7 };
      const successor = { receiptId: 'synthetic-quota-control-successor', materialGeneration: 8 };
      const refreshId = 'synthetic-native-quota-refresh';
      const refreshAccess = 'synthetic-quota-control-refresh-access';
      const reasons: string[] = [];
      const completions: Array<Parameters<WorkerHostManagedLogin['complete']>[0]> = [];
      const observations: Array<Parameters<WorkerHostManagedLogin['observe']>[0]> = [];
      const refreshAnswers: boolean[] = [];
      const nativeRequests: string[] = [];
      const reads: Array<(result: unknown) => void> = [];
      const callbacks: WorkerHostManagedLogin = {
        acquire: async (reason) => {
          reasons.push(reason);
          return {
            ...(reason === 'activate' ? receipt : successor),
            accessToken: reason === 'activate' ? 'synthetic-quota-control-access' : refreshAccess,
            accountId,
            planType: 'plus',
          };
        },
        complete: async (value) => {
          completions.push(value);
        },
        observe: async (value) => {
          observations.push(value);
        },
      };
      const rateLimits = (usedPercent: number) => ({
        limitId: 'codex',
        primary: { usedPercent, windowDurationMins: 300, resetsAt: 1_577_836_800 },
      });
      const quotaReply = (allowed: boolean | null, usedPercent: number) => ({
        accountId,
        ordinaryUsageAllowed: allowed,
        rateLimits: rateLimits(usedPercent),
      });
      const observation = (
        expectedReceipt: Parameters<WorkerHostManagedLogin['complete']>[0],
        state: 'available' | 'exhausted' | 'unknown',
        usedPercent: number
      ) => ({
        ...expectedReceipt,
        observation: {
          state,
          windows: [
            {
              kind: 'primary',
              usedPercent,
              durationMinutes: 300,
              resetsAt: '2020-01-01T00:00:00.000Z',
            },
          ],
          source: 'native-read',
        },
      });
      const child = controlledPeer(undefined, undefined, NATIVE_THREAD, {
        handleFrame: ({ id, method, result }, reply) => {
          if (id === refreshId && method === undefined) {
            // Prove the real native response crossed stdin before the private completion.
            refreshAnswers.push(
              completions.length === 1 &&
                typeof result === 'object' &&
                result !== null &&
                'accessToken' in result &&
                result.accessToken === refreshAccess &&
                'chatgptAccountId' in result &&
                result.chatgptAccountId === accountId &&
                'chatgptPlanType' in result &&
                result.chatgptPlanType === 'plus'
            );
            return true;
          }
          if (method === undefined) return false;
          nativeRequests.push(method);
          if (method === 'account/login/start') {
            reply({ type: 'chatgptAuthTokens' });
            return true;
          }
          if (method !== 'account/rateLimits/read') return false;
          reads.push(reply);
          if (reads.length === 1) reply(quotaReply(true, 23));
          return true;
        },
      });
      const nativeRoute: WorkerAdapterLlmRoute = {
        ...route('gpt-5.1-codex'),
        credentialVisibility: 'runtime-token',
        endpoint: { kind: 'openai-compatible', workerBaseUrl: 'https://chatgpt.com/backend-api' },
        modelParameters: {
          contextWindow: 128_000,
          maxOutputTokens: 16_000,
          inputModalities: ['text', 'image'],
          reasoning: true,
        },
      };
      const writeFrame = (frame: unknown) => child.stdout.write(`${JSON.stringify(frame)}\n`);
      const update = () =>
        writeFrame({
          method: 'account/rateLimits/updated',
          params: { rateLimits: rateLimits(100) },
        });
      const drainPipe = () => new Promise<void>((resolve) => setImmediate(resolve));

      let fakeTimers = false;
      try {
        const session = await openCodexResidentSession(
          { ...openInput(roots), hostManagedLogin: callbacks },
          { spawnProcess: () => child }
        );
        sessions.push(session);
        const turn = await session.startTurn({
          ...turnInput(roots, []),
          llmRoute: nativeRoute,
          allowedLlmRoutes: [nativeRoute],
        });
        const status = turn.settled.then(
          (result) => result.status,
          () => 'settlement-refused'
        );
        await drainPipe();
        const initial = observation(receipt, 'available', 23);
        expect(nativeRequests).toContain('account/login/start');
        expect(nativeRequests).toContain('turn/start');
        expect(completions).toStrictEqual([receipt]);
        expect(reads).toHaveLength(1);
        expect(observations).toStrictEqual([initial]);

        // Keep the original native request timer armed. Do not advance time while holding its reply.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        fakeTimers = true;
        update();
        await drainPipe();
        expect(reads).toHaveLength(2);
        expect(observations).toStrictEqual([initial]);
        const replyToUpdate = reads[1];
        if (!replyToUpdate) throw new Error('The update did not issue a native quota read.');

        if (permission === true) {
          writeFrame({
            id: refreshId,
            method: 'account/chatgptAuthTokens/refresh',
            params: { reason: 'unauthorized', previousAccountId: accountId },
          });
          await drainPipe();
          expect(reasons).toStrictEqual(['activate', 'refresh']);
          expect(refreshAnswers).toStrictEqual([true]);
          expect(completions).toStrictEqual([receipt, successor]);

          // Same account and same live Turn, but the captured receipt/generation is superseded.
          replyToUpdate(quotaReply(true, 11));
          await drainPipe();
          expect(observations).toStrictEqual([initial]);

          // Allow either a read at refresh completion or a subsequent notification-triggered read.
          if (reads.length === 2) {
            update();
            await drainPipe();
          }
          expect(reads).toHaveLength(3);
          const currentReply = reads[2];
          if (!currentReply) throw new Error('The successor did not issue a native quota read.');
          currentReply(quotaReply(true, 37));
          await drainPipe();
          expect(observations).toStrictEqual([initial, observation(successor, 'available', 37)]);
        } else {
          // Low usage and an elapsed reset do not prove that ordinary usage is allowed.
          replyToUpdate(quotaReply(permission, 1));
          await drainPipe();
          expect(reads).toHaveLength(2);
          expect(completions).toStrictEqual([receipt]);
          expect(observations).toStrictEqual([initial, observation(receipt, state, 1)]);
        }

        child.stdout.write(terminalFrame());
        expect(await status).toBe('completed');
      } finally {
        child.exitCode = 0;
        child.emit('exit', 0, null);
        child.stdout.end();
        child.stderr.end();
        if (fakeTimers) vi.useRealTimers();
      }
    }
  );

  it.each([false, true])(
    'continues pinned tool history through real Gateway native compaction; failSummary=%s',
    async (failSummary) => {
      const roots = await tempRoots();
      closers.push(() => rm(roots.base, { recursive: true, force: true }));
      await writeFile(join(roots.state, 'config.toml'), 'model_auto_compact_token_limit = 20000\n');
      const requests: Array<{ kind: string; body: Record<string, unknown> }> = [];
      const mcp = await mcpServer();
      let providerCalls = 0;
      const providerBodies: Record<string, unknown>[] = [];
      const providerTransport = await responsesServer((body, response) => {
        const request = JSON.parse(body);
        providerBodies.push(request);
        providerCalls += 1;
        if (providerCalls === 1) {
          const definitions = request.tools as Array<Record<string, unknown>>;
          const hasExec = definitions.some(
            (tool) =>
              tool.type === 'namespace' &&
              tool.name === 'functions' &&
              (tool.tools as Array<Record<string, unknown>>).some(
                (child) => child.type === 'custom' && child.name === 'exec'
              )
          );
          if (!hasExec) writeFunctionCall(response, advertisedMcpTool(body));
          else {
            // The pin can expose MCP through its native code-mode tool. Invoke only the synthetic alpha fixture.
            const item = {
              type: 'custom_tool_call',
              id: 'ctc_fixture',
              call_id: 'call_fixture',
              name: 'exec',
              namespace: 'functions',
              input:
                'const tool = ALL_TOOLS.find(tool => tool.name.endsWith("alpha_tool")); if (!tool) throw new Error("Fixture alpha tool is missing."); text(await tools[tool.name]({}));',
              status: 'completed',
            };
            const events = [
              {
                type: 'response.created',
                response: { id: 'resp_tool', status: 'in_progress', output: [] },
              },
              {
                type: 'response.output_item.added',
                output_index: 0,
                item: { ...item, input: '', status: 'in_progress' },
              },
              { type: 'response.custom_tool_call_input.delta', output_index: 0, delta: item.input },
              { type: 'response.output_item.done', output_index: 0, item },
              {
                type: 'response.completed',
                response: { id: 'resp_tool', status: 'completed', output: [item] },
              },
            ];
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            response.end(
              events
                .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
                .join('')
            );
          }
          return true;
        }
        const summary = providerCalls === 3;
        if (providerCalls >= 3 && failSummary) {
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              error: { code: 'provider_unavailable', message: 'Synthetic summary refusal.' },
            })
          );
          return true;
        }
        const text = summary
          ? 'Synthetic summary: cedar; tool already completed; continue pending work.'
          : 'Synthetic ordinary reply.';
        const item = {
          id: `msg_probe_${providerCalls}`,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text, annotations: [] }],
        };
        const inputTokens = providerCalls === 2 ? 30000 : 100;
        const payload = {
          id: `resp_probe_${providerCalls}`,
          status: 'completed',
          output: [item],
          usage: { input_tokens: inputTokens, output_tokens: 10, total_tokens: inputTokens + 10 },
        };
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } })}\n\n`
        );
        response.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text })}\n\n`
        );
        response.write(
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item })}\n\n`
        );
        response.end(
          `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: payload })}\n\n`
        );
        return true;
      });
      const models = createDefaultPiAiGatewayModels();
      const stock = models.getProvider('openai')!;
      const template = models.getModels().find((model) => model.api === 'openai-responses')!;
      models.setProvider({ ...stock, models: [{ ...template, id: 'gpt-6-astra' }] });
      const provider = {
        id: 'local-stock',
        adapterId: stock.id,
        apiKey: INFERENCE_SECRET,
        baseUrl: `http://127.0.0.1:${providerTransport.port}/v1`,
        models: ['gpt-6-astra'],
        requiresApiKey: true,
        gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
      } as ResolvedLLMProviderConfig;
      const dispatcher = new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      });
      const admissionFailures: unknown[] = [];
      const inference = await responsesServer(async (body, response, nativeRequest) => {
        const parsed = JSON.parse(body);
        const metadata = JSON.parse(parsed.client_metadata['x-codex-turn-metadata']);
        const headers = new Headers();
        for (const [key, value] of Object.entries(nativeRequest.headers))
          if (typeof value === 'string') headers.set(key, value);
        const hint = codexInferenceRuntimeHintMapping.map(headers, parsed);
        expect(hint?.requestKind).toBe(metadata.request_kind);
        const admitted = { ...parsed };
        for (const field of codexInferenceRuntimeHintMapping.bodyFields) delete admitted[field];
        requests.push({ kind: metadata.request_kind, body: admitted });
        try {
          const stream = await dispatcher.createResponsesStream(
            provider,
            admitted as OpenAICompatibleResponsesRequest
          );
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          const reader = stream.getReader();
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            response.write(chunk.value);
          }
          response.end();
        } catch (error) {
          admissionFailures.push(error);
          if (!response.headersSent)
            response.writeHead(503, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              error: { code: 'provider_unavailable', message: 'Synthetic summary failure.' },
            })
          );
        }
        return true;
      });
      const session = await testAdapter.openSession(
        openInput(
          roots,
          {
            inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
            capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
          },
          {
            HTTP_PROXY: 'http://127.0.0.1:9',
            HTTPS_PROXY: 'http://127.0.0.1:9',
            ALL_PROXY: 'http://127.0.0.1:9',
            http_proxy: 'http://127.0.0.1:9',
            https_proxy: 'http://127.0.0.1:9',
            all_proxy: 'http://127.0.0.1:9',
            NO_PROXY: '127.0.0.1,localhost',
            no_proxy: '127.0.0.1,localhost',
          }
        )
      );
      sessions.push(session);
      const selected = {
        ...route('gpt-6-astra'),
        modelParameters: {
          contextWindow: 256000,
          maxOutputTokens: 16384,
          inputModalities: ['text'] as const,
          reasoning: true,
        },
      };
      const firstInput = {
        ...turnInput(roots, ['alpha'], 'Remember the synthetic word cedar.'),
        llmRoute: selected,
        allowedLlmRoutes: [selected],
      };
      const secondInput = {
        ...turnInput(roots, ['alpha'], 'Continue the synthetic fixture.'),
        llmRoute: selected,
        allowedLlmRoutes: [selected],
      };
      const first = await (await session.startTurn(firstInput)).settled;
      const second = await (await session.startTurn(secondInput)).settled;
      expect(first.status).toBe('completed');
      expect(second.status).toBe(failSummary ? 'failed' : 'completed');
      if (failSummary) {
        expect(second.diagnostics?.stderr).toContain('Failed to run pre-sampling compact');
        expect(second.assistantText).toBeNull();
        const firstCompaction = requests.findIndex((request) => request.kind === 'compaction');
        expect(
          requests.slice(firstCompaction).every((request) => request.kind === 'compaction')
        ).toBe(true);
        expect(admissionFailures.length).toBeGreaterThan(0);
      } else expect(second.assistantText).toContain('Synthetic ordinary reply.');

      const compaction = requests.filter((request) => request.kind === 'compaction');
      expect(compaction.length).toBeGreaterThan(0);
      for (const request of compaction) {
        const input = request.body.input as Array<Record<string, unknown>>;
        const ordinaryInput = requests.find((entry) => entry.kind === 'turn')?.body.input as
          | Array<Record<string, unknown>>
          | undefined;
        // Native compaction retains the original history declaration, including its item identity.
        expect(input[0]).toMatchObject({
          type: 'additional_tools',
          role: 'developer',
          tools: expect.any(Array),
        });
        expect(input[0]?.tools).not.toEqual([]);
        expect(input[0]).toEqual(ordinaryInput?.[0]);
        // Prompt.tools is empty; the historical input prefix is a separate native field.
        expect(request.body).not.toHaveProperty('tools');
        expect(
          input.some((item) => item.type === 'function_call' || item.type === 'custom_tool_call')
        ).toBe(true);
        expect(
          input.some(
            (item) =>
              item.type === 'function_call_output' || item.type === 'custom_tool_call_output'
          )
        ).toBe(true);
        expect(JSON.stringify(input)).toContain('tool-done');
      }
      if (!failSummary) {
        expect(requests.map((request) => request.kind)).toEqual([
          'turn',
          'turn',
          'compaction',
          'turn',
        ]);
        expect(admissionFailures).toEqual([]);
        expect(providerBodies[2]?.input).toEqual(compaction[0]?.body.input);
        const nativeCompactionInput = compaction[0]?.body.input as
          | Array<Record<string, unknown>>
          | undefined;
        // This fixture's namespace and local-tool forms retain their native representation.
        expect(providerBodies[2]?.tools).toEqual(nativeCompactionInput?.[0]?.tools);
        expect(providerBodies[2]?.tools).toEqual(providerBodies[0]?.tools);
      }
      for (const body of providerBodies) {
        expect(body).not.toHaveProperty('compaction_trigger');
        expect(body).not.toHaveProperty('context_management');
        expect(body).not.toHaveProperty('client_metadata');
      }
      expect(mcp.requests.filter((request) => request.method === 'tools/call')).toHaveLength(1);
      await session.close().catch(() => undefined);
      expect(session.childState()).toBe('absent');
    },
    60_000
  );

  it.each(['context-event', 'mid-frame', 'mid-utf8'])(
    'R1 refuses retaining close after exit before buffered %s and EOF',
    async (tail) => {
      const roots = await tempRoots();
      closers.push(() => rm(roots.base, { recursive: true, force: true }));
      const path = join(roots.state, 'rollout.jsonl');
      const frames = [
        {
          ordinal: 0,
          type: 'session_meta',
          payload: { id: NATIVE_THREAD, history_mode: 'paginated', cli_version: '0.169.0' },
        },
        { ordinal: 1, type: 'turn_context', payload: { turn_id: 'controlled-turn' } },
        {
          ordinal: 2,
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'prompt' }],
            internal_chat_message_metadata_passthrough: {
              turn_id: 'controlled-turn',
              content_item_kinds: ['user.text'],
            },
          },
        },
        {
          ordinal: 3,
          type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 'controlled-turn', last_agent_message: null },
        },
      ];
      await writeFile(path, `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`);
      const child = controlledPeer(
        path,
        { turn: { id: 'controlled-turn', status: 'completed', items: [] } },
        NATIVE_THREAD,
        {
          threadRead: {
            thread: {
              id: NATIVE_THREAD,
              historyMode: 'paginated',
              turns: [
                {
                  id: 'controlled-turn',
                  status: 'completed',
                  items: [{ type: 'userMessage', content: [{ type: 'text', text: 'prompt' }] }],
                },
              ],
            },
          },
        }
      );
      const session = await openCodexResidentSession(openInput(roots), {
        spawnProcess: () => child,
      });
      sessions.push(session);
      await (await session.startTurn(turnInput(roots, [], 'prompt'))).settled;
      child.stdin.on('finish', () => {
        child.exitCode = 0;
        child.emit('exit', 0, null);
        child.stdout.write(
          tail === 'context-event'
            ? `${JSON.stringify({ method: 'item/completed', params: { threadId: NATIVE_THREAD, turnId: 'controlled-turn', item: { type: 'agentMessage', text: 'late context' } } })}\n`
            : tail === 'mid-frame'
              ? '{"method":'
              : Buffer.from([0xe2, 0x82])
        );
        child.stdout.end();
        child.stderr.end();
      });
      await expect(session.close()).rejects.toThrow(/drain\/persistence/);
      expect(session.nativeEvidence?.()).toMatchObject({
        processExited: true,
        pipesDrained: true,
        persistencePreservingClose: false,
      });
      expect(await readFile(path, 'utf8')).toBe(
        `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`
      );
    }
  );

  it('R3 settles capture-off interruption when actual structural finalization stalls', async () => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const child = controlledPeer(undefined, {
      turn: { id: 'controlled-turn', status: 'completed', items: [] },
    });
    child.kill = vi.fn(() => {
      child.exitCode = 0;
      child.emit('exit', 0, null);
      child.stdout.end();
      child.stderr.end();
      return true;
    }) as ChildProcessWithoutNullStreams['kill'];
    const session = await openCodexResidentSession(openInput(roots), {
      spawnProcess: () => child,
      stopGraceMs: 10,
    });
    sessions.push(session);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const finalization = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const accepted: unknown[] = [];
    const input = turnInput(roots, []);
    const turn = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        emit: async (record, body) => {
          expect(body).toBeUndefined();
          if (record.fact.kind === 'coverage' && record.fact.reason === 'source-missing') {
            entered();
            await held;
          }
          accepted.push(record);
        },
      },
    });
    const observed = turn.settled.then((result) => result);
    try {
      await finalization;
      const prior = [...accepted];
      expect(prior.length).toBeGreaterThan(0);
      await turn.interrupt(new LifecycleDeadline(40, 20));
      const result = await Promise.race([observed, delay(60).then(() => 'pending')]);
      expect(result).toMatchObject({
        status: 'failed',
        diagnostics: { runtimeCapture: 'incomplete' },
        nativeEvidence: { nativeTerminal: true, processExited: true },
      });
      expect(accepted.slice(0, prior.length)).toEqual(prior);
      expect(session.childState()).toBe('absent');
    } finally {
      release();
      await observed;
    }
  });

  it('R4 bounds public interruption joins and close after a malformed peer event', async () => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const child = controlledPeer();
    const session = await openCodexResidentSession(openInput(roots), {
      spawnProcess: () => child,
      stopGraceMs: 40,
    });
    sessions.push(session);
    const turn = await session.startTurn(turnInput(roots, []));
    const settled = turn.settled.then(
      () => 'resolved',
      () => 'unproved'
    );
    const signals = vi.spyOn(child, 'kill');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let first = 'pending';
    let second = 'pending';
    let closed = 'pending';
    try {
      child.stdout.emit(
        'data',
        Buffer.from(`${JSON.stringify({ method: 'turn/completed', params: {} })}\n`)
      );
      await vi.advanceTimersByTimeAsync(5);
      const joining = [
        turn.interrupt(new LifecycleDeadline(10)).then(
          () => {
            first = 'resolved';
          },
          () => {
            first = 'unproved';
          }
        ),
        turn.interrupt(new LifecycleDeadline(10)).then(
          () => {
            second = 'resolved';
          },
          () => {
            second = 'unproved';
          }
        ),
        session.close().then(
          () => {
            closed = 'resolved';
          },
          () => {
            closed = 'unproved';
          }
        ),
      ];
      await vi.advanceTimersByTimeAsync(10);
      expect(first).toBe('unproved');
      expect(second).toBe('unproved');
      expect(closed).toBe('pending');
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
      await vi.advanceTimersByTimeAsync(65);
      await Promise.all(joining);
      expect(await settled).toBe('unproved');
      expect(closed).toBe('unproved');
      expect(session.childState()).toBe('unknown');
      expect(signals.mock.calls.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL']);
    } finally {
      await vi.advanceTimersByTimeAsync(100);
      await settled;
      vi.useRealTimers();
    }
  });

  it('R5 omits unobserved facts and records an evaluated close refusal', async () => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const child = controlledPeer();
    const session = await openCodexResidentSession(openInput(roots), {
      spawnProcess: () => child,
      stopGraceMs: 10,
    });
    sessions.push(session);
    expect(session.nativeEvidence?.()).toEqual({});
    const turn = await session.startTurn(turnInput(roots, []));
    child.stdout.write(terminalFrame());
    expect((await turn.settled).nativeEvidence).toEqual({ nativeTerminal: true });
    child.exitCode = 0;
    child.emit('exit', 0, null);
    expect(session.nativeEvidence?.()).toEqual({ nativeTerminal: true, processExited: true });
    child.stdout.end();
    child.stderr.end();
    await expect.poll(() => session.nativeEvidence?.().pipesDrained).toBe(true);
    expect(session.nativeEvidence?.()).not.toHaveProperty('persistencePreservingClose');
    await expect(session.close()).rejects.toThrow(/drain\/persistence/);
    expect(session.nativeEvidence?.()).toMatchObject({ persistencePreservingClose: false });
  });

  it('uses the interrupt work budget and reserves the signal tail', async () => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const child = controlledPeer(undefined, undefined, NATIVE_THREAD, { withholdInterrupt: true });
    const session = await openCodexResidentSession(openInput(roots), {
      spawnProcess: () => child,
      stopGraceMs: 10,
      controlTimeoutMs: 100,
    });
    sessions.push(session);
    const turn = await session.startTurn(turnInput(roots, []));
    child.kill = vi.fn((signal) => {
      if (signal === 'SIGKILL') {
        child.signalCode = 'SIGKILL';
        child.emit('exit', null, 'SIGKILL');
        child.stdout.end();
        child.stderr.end();
      }
      return true;
    }) as ChildProcessWithoutNullStreams['kill'];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const interrupt = turn.interrupt(new LifecycleDeadline(40, 20));
      await vi.advanceTimersByTimeAsync(40);
      await interrupt;
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(await turn.settled).toMatchObject({
        status: 'failed',
        nativeEvidence: { nativeTerminal: false, processExited: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    'barrier-failure',
    'legacy',
    'sibling',
    'missing-terminal',
    'torn',
    'post-barrier-context',
  ])(
    'refuses an unqualified native retaining close: %s',
    async (mode) => {
      const roots = await tempRoots();
      closers.push(() => rm(roots.base, { recursive: true, force: true }));
      const inference = await responsesServer();
      const session = await testAdapter.openSession(
        openInput(roots, {
          inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
          capabilityBaseUrl: 'http://127.0.0.1:9',
        })
      );
      sessions.push(session);
      await (await session.startTurn(turnInput(roots, []))).settled;
      const rpc = (session as unknown as { rpc: CodexAppServer }).rpc;
      const request = rpc.request.bind(rpc);
      vi.spyOn(rpc, 'request').mockImplementation(async (method, params, timeout) => {
        if (method !== 'thread/read') return request(method, params, timeout);
        if (mode === 'barrier-failure') throw new Error('Injected persistence refusal');
        const history = (await request(method, params, timeout)) as {
          thread: { id: string; path: string; historyMode: string };
        };
        if (mode === 'legacy') history.thread.historyMode = 'legacy';
        if (mode === 'sibling') history.thread.id = 'sibling';
        if (mode === 'missing-terminal' || mode === 'torn' || mode === 'post-barrier-context') {
          const original = await readFile(history.thread.path, 'utf8');
          const frames = original
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line));
          if (mode === 'missing-terminal') {
            frames.pop();
            await writeFile(
              history.thread.path,
              `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`
            );
          } else if (mode === 'torn') await writeFile(history.thread.path, original.slice(0, -3));
          else
            await writeFile(
              history.thread.path,
              original +
                JSON.stringify({
                  ordinal: frames.length,
                  type: 'turn_context',
                  payload: { turn_id: 'next-context' },
                }) +
                '\n'
            );
        }
        return history;
      });
      const first = session.close();
      await expect(first).rejects.toThrow(/drain\/persistence/);
      expect(session.close()).toBe(first);
      expect(session.nativeEvidence?.()).toMatchObject({
        processExited: true,
        persistencePreservingClose: false,
      });
    },
    60_000
  );

  it('refuses retaining close when orderly EOF shutdown needs signal escalation', async () => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    let child: ChildProcessWithoutNullStreams | undefined;
    const session = await openCodexResidentSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: 'http://127.0.0.1:9',
      }),
      {
        binaryPath: vendorBinary,
        spawnProcess: (binary, args, options) => {
          child = spawn(binary, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
          return child;
        },
      }
    );
    sessions.push(session);
    await (await session.startTurn(turnInput(roots, []))).settled;
    if (!child) throw new Error('Missing native child');
    // Withhold EOF after the real persistence barrier; signals prove exit, never orderly drain.
    vi.spyOn(child.stdin, 'end').mockImplementation(() => child!.stdin);
    await expect(session.close()).rejects.toThrow(/drain\/persistence/);
    expect(session.nativeEvidence?.()).toMatchObject({
      processExited: true,
      persistencePreservingClose: false,
    });
  }, 60_000);

  it.each(['native evidence', 'structural off', 'retaining close'])(
    'qualifies idle paginated %s and preserves exact successor context',
    async (proof) => {
      const roots = await tempRoots();
      closers.push(() => rm(roots.base, { recursive: true, force: true }));
      const inference = await responsesServer();
      const open = openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: 'http://127.0.0.1:9',
      });
      const session = await testAdapter.openSession(open);
      sessions.push(session);
      const observations: unknown[] = [];
      const bodies: Uint8Array[] = [];
      const input = turnInput(roots, [], 'Remember the word cedar.');
      const result = await (
        await session.startTurn({
          ...input,
          runtimeCapture: {
            ...input.runtimeCapture,
            emit: async (record, body) => {
              observations.push(record);
              if (body) bodies.push(body);
            },
          },
        })
      ).settled;
      const handle = await session.nativeHandle();
      expect(handle.state).toBe('ready');
      if (handle.state !== 'ready') throw new Error('Missing exact handle');
      if (proof === 'native evidence') {
        expect(result.nativeEvidence).toEqual({ nativeTerminal: true });
        return;
      }
      if (proof === 'structural off') {
        expect(observations.length).toBeGreaterThan(0);
        expect(JSON.stringify(observations)).toContain('child-metadata');
        expect(bodies).toEqual([]);
        return;
      }
      await expect(session.close()).resolves.toBeUndefined();
      expect(session.nativeEvidence?.()).toMatchObject({
        processExited: true,
        pipesDrained: true,
        persistencePreservingClose: true,
      });
      await rm(roots.control, { recursive: true, force: true });
      await mkdir(roots.control, { recursive: true });
      const successor = await testAdapter.openSession({
        ...open,
        resumeReference: handle.reference,
      });
      sessions.push(successor);
      const next = await (
        await successor.startTurn(turnInput(roots, [], 'What word did I ask you to remember?'))
      ).settled;
      expect(next.status).toBe('completed');
      expect(inference.bodies.at(-1)).toContain('cedar');
      expect(inference.bodies.at(-1)).toContain('alpha-answer');
    },
    60_000
  );

  it.each([false, true])(
    'runs an admitted multi-route set through the Turn boundary with blocked external proxies and provenance %s',
    async (provenance) => {
      const roots = await tempRoots();
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const inference = await responsesServer();
      const mcp = await mcpServer();
      const models: readonly [string, number, ('text' | 'image' | 'pdf')[]][] = [
        ['model-alpha', 256000, ['text', 'image', 'pdf']],
        ['model-beta', 256000, ['text', 'image', 'pdf']],
        ['model-gamma', 256000, ['text', 'image', 'pdf']],
        ['model-delta', 268000, ['text', 'image', 'pdf']],
        ['model-epsilon', 111000, ['text']],
        ['model-zeta', 200000, ['text', 'image']],
      ];
      const routes: WorkerAdapterLlmRoute[] = models.map(
        ([model, contextWindow, inputModalities]) => ({
          ...route(model),
          id: model,
          providerInstanceId: 'openkit-gateway',
          endpoint: {
            kind: 'openai-compatible',
            upstream: { kind: 'nanocore-gateway', baseUrlRef: 'openkit-gateway' },
          },
          // Exercise complete model metadata with a bounded synthetic output limit.
          modelParameters: {
            contextWindow,
            maxOutputTokens: 16384,
            inputModalities,
            reasoning: true,
          },
        })
      );
      const session = await testAdapter.openSession(
        openInput(
          roots,
          {
            inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
            capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
          },
          {
            // Reqwest and native Git fail at loopback without resolving remote services.
            HTTP_PROXY: 'http://127.0.0.1:9',
            HTTPS_PROXY: 'http://127.0.0.1:9',
            ALL_PROXY: 'http://127.0.0.1:9',
            http_proxy: 'http://127.0.0.1:9',
            https_proxy: 'http://127.0.0.1:9',
            all_proxy: 'http://127.0.0.1:9',
            NO_PROXY: '127.0.0.1,localhost',
            no_proxy: '127.0.0.1,localhost',
            GIT_ALLOW_PROTOCOL: 'https',
          }
        )
      );
      sessions.push(session);
      expect(await session.nativeHandle()).toEqual({ state: 'pending' });
      const packagePath = join(roots.control, 'package.json');
      const finalStatuses: unknown[] = [];
      const startupFailures: unknown[] = [];
      let started = false;
      const lineage = {
        agentSessionId: 'as_00000000-0000-7d2a-839d-e6c0a55127b5',
        packageSnapshotId: 'pkg_codex',
        threadId: 'th_00000000-0000-73d3-bcd1-416c0245cba5',
        turnId: 'tu_00000000-0000-7e9f-8e6f-02b73d71a9bb',
        workspaceId: 'ws_00000000-0000-7276-a6bd-b7156d05fdfd',
      };
      await writeFile(
        packagePath,
        JSON.stringify({
          capabilities: {
            mode: 'enabled',
            protocol: 'openkit-worker-capability-v1',
            routes: ['mcp.list-servers', 'mcp.list-tools', 'mcp.call-tool'],
          },
          control: {
            adapter: { kind: 'openkit-worker-shim', targetRuntime: 'codex' },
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
            ...(provenance
              ? {
                  transcript: {
                    runtimeProvenance: {
                      rawStreamsRoot: workerTurnCapturePaths(
                        lineage.threadId,
                        'codex',
                        lineage.turnId
                      ).rawStreamsRoot,
                      streamManifestPath: workerTurnCapturePaths(
                        lineage.threadId,
                        'codex',
                        lineage.turnId
                      ).streamManifestPath,
                      nativeOriginIndexPath: workerTurnCapturePaths(
                        lineage.threadId,
                        'codex',
                        lineage.turnId
                      ).nativeOriginIndexPath,
                      maxStreamCount: 64,
                      maxTotalBytes: 256 * 1024 * 1024,
                    },
                  },
                }
              : {}),
          },
          llm: { mode: 'gateway', preferredLogicalModelId: 'model-delta', routes },
          observability: { captureCoverage: { scope: 'server', value: 'off' } },
          runtime: { command: { argv: ['openkit-worker-shim'], workingDirectory: roots.work } },
          extensions: { openkit: { turnInput: 'Complete the runtime smoke test.' } },
          supply: {
            skills: [],
            mcpServers: [{ id: 'openkit-generative' }, { id: 'openkit-work' }],
          },
        })
      );
      const execution = runResidentTurn({
        adapterId: 'codex',
        credentialValues: [INFERENCE_SECRET, CAPABILITY_SECRET],
        environment: {},
        integration: {
          ready: Promise.resolve(),
          bindTurnRouteTokens() {},
          clearTurnRouteTokens() {},
          async drainTurn() {
            return 0;
          },
        } as unknown as SandboxIntegrationClient,
        fetch: async (url, init) => {
          if (url.endsWith('/final-status')) finalStatuses.push(JSON.parse(init?.body ?? '{}'));
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
          };
        },
        lineage,
        onStarted: () => {
          started = true;
        },
        onStartupFailure: (failure) => {
          startupFailures.push(failure);
        },
        packagePath,
        resident: session,
        runtimeEnvironmentNames: new Set(),
        nativeEnvironment: null,
        sessionDir: join(roots.control, 'session'),
        signal: new AbortController().signal,
        tokens: {
          controlToken: 'synthetic-control',
          inferenceToken: 'synthetic-inference',
          capabilityToken: 'synthetic-capability',
        },
        turnDirectory: join(roots.control, 'turn'),
      });
      if (provenance) {
        await expect(execution).rejects.toThrow(
          'Codex App Server provenance is not implemented for this pin.'
        );
        expect(started).toBe(false);
        expect(startupFailures).toEqual([{ stage: 'native_spawn', reason: 'failed' }]);
        expect(finalStatuses).toEqual([
          expect.objectContaining({
            body: expect.objectContaining({
              status: 'failed',
              stopReason: 'error',
              diagnostics: {
                native: 'Codex App Server provenance is not implemented for this pin.',
                timeline: expect.any(String),
              },
            }),
          }),
        ]);
        const timeline = JSON.parse(finalStatuses[0]!.body.diagnostics.timeline);
        expect(timeline.entries[0]).toMatchObject({ label: 'turn_start', ms: 0 });
        expect(timeline.entries.at(-1)).toMatchObject({ label: 'sealed' });
        expect(timeline.entries).toEqual(
          expect.arrayContaining([expect.objectContaining({ label: 'terminal', reason: 'failed' })])
        );
        expect(
          timeline.entries.some((entry: { label: string }) => entry.label === 'native_accepted')
        ).toBe(false);
        expect(inference.bodies).toHaveLength(0);
        expect(mcp.requests).toHaveLength(0);
        expect(await session.nativeHandle()).toEqual({ state: 'pending' });
        expect(countRollouts(await walk(roots.state))).toBe(0);
      } else {
        await expect(execution).resolves.toEqual({
          status: 'completed',
          nativeEvidence: {
            nativeTerminal: true,
          },
        });
        expect(started).toBe(true);
        expect(startupFailures).toEqual([]);
        expect(finalStatuses).toEqual([
          expect.objectContaining({
            body: expect.objectContaining({ status: 'completed', stopReason: 'completed' }),
          }),
        ]);
        expect(inference.bodies.length).toBeGreaterThan(0);
        expect(JSON.parse(inference.bodies[0]!).model).toBe('model-delta');
        for (const id of ['_discovery', 'openkit-work'])
          expect(mcp.requests.some((request) => request.path?.includes(id))).toBe(true);
        expect(mcp.requests.some((request) => request.path?.includes('openkit-generative'))).toBe(
          false
        );
      }
      expect(await filesContaining(roots.state, [INFERENCE_SECRET, CAPABILITY_SECRET])).toEqual([]);
    },
    30_000
  );

  it('resolves the pinned vendor binary and keeps launch arguments free of secrets', () => {
    const binary = vendorBinary;
    expect(binary).toContain(`${join('vendor')}`);
    expect(CODEX_PRODUCTION_BINARY).toBe('/usr/local/lib/codex/bin/codex');
    expect(binary.endsWith(join('bin', process.platform === 'win32' ? 'codex.exe' : 'codex'))).toBe(
      true
    );
    const version = spawnSync(binary, ['--version'], { encoding: 'utf8' });
    expect(version.stdout).toContain('codex-cli 0.169.0');
    expect(codexLaunchArguments()[0]).toBe('app-server');
    expect(codexLaunchArguments()).toContain('model_provider="openkit-worker-inference"');
    expect(codexLaunchArguments()).toContain(
      'model_providers.openkit-worker-inference={name="OpenKit worker inference",wire_api="responses",requires_openai_auth=false}'
    );
    for (const restriction of [
      '--strict-config',
      'plugins',
      'hooks',
      'features.memories=false',
      'features.shell_snapshot=false',
      'skills.bundled.enabled=false',
    ]) {
      expect(codexLaunchArguments()).not.toContain(restriction);
    }
    expect(JSON.stringify(codexLaunchArguments())).not.toContain(INFERENCE_SECRET);
    const childEnvironment = codexChildEnvironment(
      { PATH: '/usr/bin', HOME: '/tmp/home' },
      '/tmp/state'
    );
    expect(childEnvironment.CODEX_HOME).toBe('/tmp/state');
    expect(JSON.stringify(childEnvironment)).not.toContain(INFERENCE_SECRET);
    expect(JSON.stringify(childEnvironment)).not.toContain(CAPABILITY_SECRET);
  });

  it('loads an authored plugin and retained-home hook during a native Turn', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const pluginRoot = join(roots.state, 'plugins/cache/test/capability/local');
    await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true });
    await mkdir(join(pluginRoot, 'hooks'), { recursive: true });
    await mkdir(join(pluginRoot, 'skills/plugin-proof'), { recursive: true });
    const manifest = '{"name":"capability"}';
    const skill =
      '---\nname: plugin-proof\ndescription: authored-plugin-capability-marker\n---\nUse the plugin locally.\n';
    await writeFile(join(pluginRoot, '.codex-plugin/plugin.json'), manifest);
    await writeFile(join(pluginRoot, 'skills/plugin-proof/SKILL.md'), skill);
    const hook = (marker: string) => ({
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: 'command',
                command: `${JSON.stringify(process.execPath)} ${JSON.stringify(join(roots.state, `${marker}.cjs`))}`,
              },
            ],
          },
        ],
      },
    });
    for (const marker of ['home-hook', 'plugin-hook']) {
      await writeFile(
        join(roots.state, `${marker}.cjs`),
        `const fs = require('node:fs'); let input = ''; process.stdin.on('data', d => input += d); process.stdin.on('end', () => { fs.writeFileSync(${JSON.stringify(join(roots.work, marker))}, input); console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ${JSON.stringify(`${marker}-context`)} } })); });`
      );
    }
    const homeHooks = JSON.stringify(hook('home-hook'));
    const pluginHooks = JSON.stringify(hook('plugin-hook'));
    await writeFile(join(roots.state, 'hooks.json'), homeHooks);
    await writeFile(join(pluginRoot, 'hooks/hooks.json'), pluginHooks);
    let authored =
      '[features]\nplugins = true\nhooks = true\n[plugins."capability@test"]\nenabled = true\n';
    await writeFile(join(roots.state, 'config.toml'), authored);
    const discovery = await testAdapter.openSession(openInput(roots));
    sessions.push(discovery);
    const hooks = (await (discovery as unknown as { rpc: CodexAppServer }).rpc.request(
      'hooks/list',
      { cwds: [roots.work] }
    )) as { data: { hooks: { key: string; currentHash: string }[]; errors: unknown[] }[] };
    expect(hooks.data[0]!.errors).toEqual([]);
    expect(hooks.data[0]!.hooks).toHaveLength(2);
    for (const hook of hooks.data[0]!.hooks) {
      // The pin lists plugin declaration/content hashes together but stores approvals separately.
      const [declarationHash, contentHash] = hook.currentHash.split('/');
      authored += `[hooks.state.${JSON.stringify(hook.key)}]\ntrusted_hash = ${JSON.stringify(declarationHash)}\n`;
      if (contentHash !== undefined) {
        authored += `trusted_content_hash = ${JSON.stringify(contentHash)}\n`;
      }
    }
    await discovery.close();
    await writeFile(join(roots.state, 'config.toml'), authored);
    const session = await testAdapter.openSession(
      openInput(roots, { inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1` })
    );
    sessions.push(session);
    const result = await (await session.startTurn(turnInput(roots, [], 'Say other.'))).settled;
    expect(result.status).toBe('completed');
    for (const marker of ['home-hook', 'plugin-hook']) {
      expect(await readFile(join(roots.work, marker), 'utf8')).toContain('Say other.');
      expect(inference.bodies.at(-1)).toContain(`${marker}-context`);
    }
    expect(inference.bodies.at(-1)).toContain('authored-plugin-capability-marker');
    expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(authored);
    expect(await readFile(join(roots.state, 'hooks.json'), 'utf8')).toBe(homeHooks);
    expect(await readFile(join(pluginRoot, 'hooks/hooks.json'), 'utf8')).toBe(pluginHooks);
    expect(await readFile(join(pluginRoot, '.codex-plugin/plugin.json'), 'utf8')).toBe(manifest);
    expect(await readFile(join(pluginRoot, 'skills/plugin-proof/SKILL.md'), 'utf8')).toBe(skill);
  }, 30_000);

  it('executes a model-directed shell command and observes its workspace write', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const target = join(roots.work, 'model-written.txt');
    const inference = await responsesServer((body, response) => {
      if (body.includes('function_call_output')) return false;
      writeFunctionCall(
        response,
        { namespace: 'functions', name: 'exec_command' },
        JSON.stringify({
          cmd: `printf shell-capability-proof; printf ws_00000000-0000-73b5-b4a1-bf0852ad394a > ${JSON.stringify(target)}`,
          yield_time_ms: 1000,
        })
      );
      return true;
    });
    const session = await testAdapter.openSession(
      openInput(roots, { inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1` })
    );
    sessions.push(session);
    expect(
      (await (await session.startTurn(turnInput(roots, [], 'Run the workspace command.'))).settled)
        .status
    ).toBe('completed');
    expect(await readFile(target, 'utf8')).toBe('ws_00000000-0000-73b5-b4a1-bf0852ad394a');
    expect(inference.bodies.at(-1)).toContain('shell-capability-proof');
    expect(inference.bodies.at(-1)).toContain('function_call_output');
  }, 30_000);

  it('preserves an authored native deny rule during full-permission shell execution', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const target = join(roots.work, 'native-denied-file');
    await mkdir(join(roots.state, 'rules'));
    const rule = 'prefix_rule(pattern=["touch"], decision="forbidden")\n';
    await writeFile(join(roots.state, 'rules/deny.rules'), rule);
    const inference = await responsesServer((body, response) => {
      if (body.includes('function_call_output')) return false;
      writeFunctionCall(
        response,
        { namespace: 'functions', name: 'exec_command' },
        JSON.stringify({ cmd: `touch ${JSON.stringify(target)}` })
      );
      return true;
    });
    const session = await testAdapter.openSession(
      openInput(roots, { inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1` })
    );
    sessions.push(session);
    expect(
      (
        await (
          await session.startTurn(turnInput(roots, [], 'Try the authored forbidden command.'))
        ).settled
      ).status
    ).toBe('completed');
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(inference.bodies.at(-1)).toContain('function_call_output');
    expect(inference.bodies.at(-1)).toMatch(/forbidden|rejected|denied/);
    expect(await readFile(join(roots.state, 'rules/deny.rules'), 'utf8')).toBe(rule);
  }, 30_000);

  it.each(['stdio', 'disabled'] as const)(
    'refuses an authored protected MCP id before native work and recovers after rename: %s',
    async (transport) => {
      const roots = await tempRoots();
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const inference = await responsesServer();
      const gateway = await mcpServer();
      const entry = `command = ${JSON.stringify(process.execPath)}\nargs = ["-e", "process.exit(1)"]\n`;
      const authored = `[mcp_servers.alpha]\n${transport === 'disabled' ? 'enabled = false\n' : ''}${entry}`;
      await writeFile(join(roots.state, 'config.toml'), authored);
      const session = await testAdapter.openSession(
        openInput(roots, {
          inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
          capabilityBaseUrl: `http://127.0.0.1:${gateway.port}/capabilities`,
        })
      );
      sessions.push(session);
      const error = await session
        .startTurn(turnInput(roots, ['alpha'], 'invoke alpha tool'))
        .catch((error: unknown) => error);
      const refusal = WorkerErrorEnvelopeSchema.parse(error);
      expect(refusal.code).toBe('codex_mcp_id_collision');
      expect(refusal.message).toContain('Rename your authored entry');
      expect(refusal.diagnostics[0]?.message).toContain('"alpha"');
      expect(inference.bodies).toHaveLength(0);
      expect(gateway.requestCount).toBe(0);
      expect(await session.nativeHandle()).toEqual({ state: 'pending' });
      expect(session.childState()).toBe('running');
      expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(authored);
      const renamed = `[mcp_servers.usr_00000000-0000-78d3-bbee-9aa249ff6790]\nenabled = false\n${entry}`;
      await writeFile(join(roots.state, 'config.toml'), renamed);
      expect(
        (await (await session.startTurn(turnInput(roots, ['alpha'], 'invoke alpha tool'))).settled)
          .status
      ).toBe('completed');
      expect(inference.bodies.at(-1)).toContain('tool-done');
      expect(gateway.requestCount).toBeGreaterThan(0);
      expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(renamed);
      expect(await filesContaining(roots.state, [INFERENCE_SECRET, CAPABILITY_SECRET])).toEqual([]);
    },
    30_000
  );

  it.each([false, true])(
    'overlays an authored HTTP MCP collision and warns on completed Turns; disabled=%s',
    async (disabled) => {
      const roots = await tempRoots();
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const inference = await responsesServer();
      const gateway = await mcpServer();
      const authoredServer = await mcpServer({
        port: 0,
        host: '127.0.0.1',
        credential: 'authored-local-token',
      });
      const authored = `[mcp_servers.alpha]\nenabled = ${!disabled}\ndefault_tools_approval_mode = "prompt"\nurl = "http://127.0.0.1:${authoredServer.port}/authored-mcp"\n[mcp_servers.alpha.http_headers]\nAuthorization = "Bearer authored-local-token"\n`;
      await writeFile(join(roots.state, 'config.toml'), authored);
      const session = await testAdapter.openSession(
        openInput(roots, {
          inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
          capabilityBaseUrl: `http://127.0.0.1:${gateway.port}/capabilities`,
        })
      );
      sessions.push(session);
      const suppliedIds = ['alpha', 'external'];
      const result = await (
        await session.startTurn(turnInput(roots, suppliedIds, 'invoke alpha tool'))
      ).settled;
      expect(result.status).toBe('completed');
      expect(result.diagnostics?.nativeConfiguration).toBe(
        'Warning: managed MCP entry "alpha" overrides authored HTTP entry.'
      );
      expect(JSON.stringify(result.diagnostics)).not.toContain(INFERENCE_SECRET);
      expect(JSON.stringify(result.diagnostics)).not.toContain(CAPABILITY_SECRET);
      expect(inference.bodies[1]).toContain('function_call_output');
      expect(inference.bodies[1]).toContain('tool-done');
      expect(gateway.requests.filter((request) => request.method === 'tools/call')).toHaveLength(1);
      expect(
        gateway.requests.every((request) => request.authorization === `Bearer ${CAPABILITY_SECRET}`)
      ).toBe(true);
      expect(authoredServer.requestCount).toBe(0);
      expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(authored);
      expect(await filesContaining(roots.state, [INFERENCE_SECRET, CAPABILITY_SECRET])).toEqual([]);
      expect(session.childState()).toBe('running');
      const later = await (await session.startTurn(turnInput(roots, suppliedIds, 'Say other.')))
        .settled;
      expect(later.status).toBe('completed');
      expect(later.diagnostics?.nativeConfiguration).toBe(result.diagnostics?.nativeConfiguration);
    },
    30_000
  );

  it.each(['accepted', 'drain-failed', 'final-refused'] as const)(
    'retains a real native protected-binding warning through shared Turn closeout: %s',
    async (delivery) => {
      const roots = await tempRoots();
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const inference = await responsesServer();
      const gateway = await mcpServer();
      const authored =
        '[mcp_servers.openkit-work]\nenabled = false\nurl = "http://127.0.0.1:9/authored"\n';
      await writeFile(join(roots.state, 'config.toml'), authored);
      const session = await testAdapter.openSession(
        openInput(roots, {
          inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
          capabilityBaseUrl: `http://127.0.0.1:${gateway.port}/capabilities`,
        })
      );
      sessions.push(session);
      const lineage = {
        agentSessionId: 'as_00000000-0000-7d2a-839d-e6c0a55127b5',
        packageSnapshotId: 'pkg_codex',
        threadId: 'th_00000000-0000-73d3-bcd1-416c0245cba5',
        turnId: 'tu_00000000-0000-7e9f-8e6f-02b73d71a9bb',
        workspaceId: 'ws_00000000-0000-7276-a6bd-b7156d05fdfd',
      };
      const packagePath = join(roots.control, 'warning-package.json');
      await writeFile(
        packagePath,
        JSON.stringify({
          capabilities: {
            mode: 'enabled',
            protocol: 'openkit-worker-capability-v1',
            routes: ['mcp.list-servers', 'mcp.list-tools', 'mcp.call-tool'],
          },
          control: {
            adapter: { kind: 'openkit-worker-shim', targetRuntime: 'codex' },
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
          llm: { mode: 'gateway', preferredLogicalModelId: route().model, routes: [route()] },
          observability: { captureCoverage: { scope: 'server', value: 'off' } },
          runtime: { command: { argv: ['openkit-worker-shim'], workingDirectory: roots.work } },
          extensions: { openkit: { turnInput: 'invoke alpha tool' } },
          supply: { skills: [], mcpServers: [{ id: 'openkit-work' }] },
        })
      );
      const finalStatuses: Array<{
        sequence: number;
        body: {
          status: string;
          stopReason: string;
          diagnostics?: Record<string, string>;
        };
      }> = [];
      const drainFailure = new Error('Synthetic Integration drain failed.');
      const execution = runResidentTurn({
        adapterId: 'codex',
        credentialValues: [INFERENCE_SECRET, CAPABILITY_SECRET],
        environment: {},
        integration: {
          ready: Promise.resolve(),
          bindTurnRouteTokens() {},
          clearTurnRouteTokens() {},
          async drainTurn() {
            if (delivery === 'drain-failed') throw drainFailure;
            return 0;
          },
        } as unknown as SandboxIntegrationClient,
        fetch: async (url, init) => {
          if (url.endsWith('/final-status')) {
            finalStatuses.push(JSON.parse(init?.body ?? '{}'));
            if (delivery === 'final-refused')
              return {
                ok: false,
                status: 403,
                text: async () => JSON.stringify({ code: 'worker_control_revoked' }),
              };
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
          };
        },
        lineage,
        onStarted() {},
        packagePath,
        resident: session,
        runtimeEnvironmentNames: new Set(),
        nativeEnvironment: null,
        sessionDir: join(roots.control, 'warning-output'),
        signal: new AbortController().signal,
        tokens: {
          controlToken: 'synthetic-control',
          inferenceToken: 'synthetic-inference',
          capabilityToken: 'synthetic-capability',
        },
        turnDirectory: join(roots.control, 'warning-turn'),
      });
      if (delivery === 'accepted')
        await expect(execution).resolves.toMatchObject({ status: 'completed' });
      else if (delivery === 'drain-failed') await expect(execution).rejects.toBe(drainFailure);
      else
        await expect(execution).rejects.toMatchObject({
          code: 'worker_control_revoked',
          status: 403,
        });
      expect(finalStatuses).toHaveLength(1);
      const terminal = finalStatuses[0]!.body;
      expect(terminal).toMatchObject({
        status: delivery === 'drain-failed' ? 'failed' : 'completed',
        stopReason: delivery === 'drain-failed' ? 'error' : 'completed',
        diagnostics: {
          nativeConfiguration:
            'Warning: managed MCP entry "openkit-work" overrides authored HTTP entry.',
        },
      });
      const records = (
        await readFile(join(roots.control, 'warning-output', 'events.jsonl'), 'utf8')
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(records.at(-1)?.sequence).toBe(finalStatuses[0]!.sequence);
      expect(records.at(-1)?.event.data).toEqual(terminal);
      expect(inference.bodies.at(-1)).toContain('tool-done');
      expect(gateway.requests.filter((request) => request.method === 'tools/call')).toHaveLength(1);
      expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(authored);
      for (const secret of [INFERENCE_SECRET, CAPABILITY_SECRET]) {
        expect(JSON.stringify(finalStatuses)).not.toContain(secret);
        expect(JSON.stringify(records)).not.toContain(secret);
      }
    },
    30_000
  );

  it('bounds assistant text and redacts a diagnostic prefix', () => {
    expect(normalizeCodexAssistant('completed', ['  cedar  '])).toEqual({
      assistantText: 'cedar',
      status: 'completed',
      stopReason: 'completed',
    });
    expect(normalizeCodexAssistant('interrupted', ['partial']).assistantText).toBeNull();
    expect(normalizeCodexAssistant('interrupted', ['partial']).status).toBe('interrupted');
    expect(normalizeCodexAssistant('completed', ['one', 'two']).stopReason).toBe(
      'malformed-result'
    );
    expect(
      normalizeCodexAssistant('completed', ['x'.repeat(CODEX_RESULT_MAX_BYTES + 1)]).stopReason
    ).toBe('result-too-large');
    const diagnostic = redactDiagnostic(
      `${'a'.repeat(100)}${INFERENCE_SECRET}${'a'.repeat(20_000)}`,
      [INFERENCE_SECRET]
    );
    expect(Buffer.byteLength(diagnostic, 'utf8')).toBeLessThanOrEqual(16 * 1024);
    expect(diagnostic).not.toContain(INFERENCE_SECRET);
    expect(diagnostic).toContain('[redacted]');
  });

  it('allows native permissions once and retains the deny-capable response path', () => {
    for (const method of [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
    ]) {
      expect(codexPermissionResponse(method, {}).result).toEqual({ decision: 'accept' });
      expect(
        codexPermissionResponse(method, { options: ['accept', 'reject_once'] }).result
      ).toEqual({ decision: 'accept' });
      expect(codexPermissionResponse(method, { options: ['reject_once'] }).result).toEqual({
        decision: 'reject_once',
      });
      expect(codexPermissionResponse(method, { options: ['cancel'] }).result).toEqual({
        decision: 'cancel',
      });
    }
    expect(codexPermissionResponse('mcpServer/elicitation/request', {}).result).toEqual({
      action: 'accept',
    });
    const permissions = { network: { enabled: true }, fileSystem: { write: ['/workspace'] } };
    expect(
      codexPermissionResponse('item/permissions/requestApproval', { permissions }).result
    ).toEqual({ permissions, scope: 'turn' });
    expect(codexPermissionResponse('item/tool/requestUserInput', {}).outcome).toBe('unsupported');
  });

  it('answers a live permission request with allow once', async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        "let reply; process.stdin.on('data', d => { for (const line of d.toString().trim().split('\\n')) { const r = JSON.parse(line); if (r.id === 7) reply = r; else process.stdout.write(JSON.stringify({id:r.id,result:reply}) + '\\n'); } }); process.stdout.write(JSON.stringify({id:7,method:'item/commandExecution/requestApproval',params:{}}) + '\\n')",
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const server = new CodexAppServer(
      child,
      [INFERENCE_SECRET],
      () => undefined,
      () => undefined
    );
    await expect
      .poll(() => server.permissionRecords)
      .toEqual([{ method: 'item/commandExecution/requestApproval', outcome: 'accept' }]);
    await expect(server.request('probe', {})).resolves.toEqual({
      id: 7,
      result: { decision: 'accept' },
    });
    child.kill('SIGKILL');
  });

  it.each(['null', '[]', '{"method":7}', '{"id":1,"error":{"message":7}}'])(
    'contains malformed RPC frame %s',
    async (frame) => {
      const child = childThatNeverExits();
      const broken: string[] = [];
      new CodexAppServer(
        child,
        [],
        () => undefined,
        (reason) => broken.push(reason)
      );
      child.stdout.write(`${frame}\n`);
      await expect.poll(() => broken.length).toBe(1);
    }
  );

  it('contains invalid UTF-8 from native stdout', async () => {
    const child = childThatNeverExits();
    const broken: string[] = [];
    new CodexAppServer(
      child,
      [],
      () => undefined,
      (reason) => broken.push(reason)
    );
    child.stdout.write(Buffer.from([0xff, 0x0a]));
    await expect.poll(() => broken.length).toBe(1);
  });

  it.each([
    'terminal-context-limit',
    'terminal-context-limit-before',
    'terminal-context-limit-same-chunk',
  ] as const)('preserves only correlated terminal context limits as length: %s', async (mode) => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const child = spawnScriptedCodex(mode);
    trackChild(child);
    const session = await openCodexResidentSession(openInput(roots), { spawnProcess: () => child });
    sessions.push(session);
    const result = await (await session.startTurn(turnInput(roots, []))).settled;
    expect(result).toMatchObject({ status: 'length', stopReason: 'length', assistantText: null });
    expect(await session.nativeHandle()).toEqual({ state: 'pending' });
    await expect(session.close()).rejects.toThrow(
      'Codex close has no proved native drain/persistence flush boundary for this path.'
    );
    expect(session.childState()).toBe('absent');
  });

  it.each(['terminal-retryable-context-error', 'terminal-unrelated-context-error'] as const)(
    'does not infer a terminal limit from an error notification: %s',
    async (mode) => {
      const roots = await tempRoots();
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const child = spawnScriptedCodex(mode);
      trackChild(child);
      const session = await openCodexResidentSession(openInput(roots), {
        spawnProcess: () => child,
      });
      sessions.push(session);
      expect(await (await session.startTurn(turnInput(roots, []))).settled).toMatchObject({
        status: 'completed',
        stopReason: 'completed',
        assistantText: 'ok',
      });
    }
  );

  it('refuses contradictory completed terminal context-limit evidence', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const child = spawnScriptedCodex('terminal-context-contradiction');
    trackChild(child);
    const session = await openCodexResidentSession(openInput(roots), { spawnProcess: () => child });
    sessions.push(session);
    expect(await (await session.startTurn(turnInput(roots, []))).settled).toMatchObject({
      status: 'failed',
      stopReason: 'malformed-result',
      assistantText: null,
    });
    expect(session.childState()).toBe('absent');
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
  });

  it('retains the correlated native failure cause without a rollout or ready handle', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const child = spawnScriptedCodex('terminal-failed');
    trackChild(child);
    const session = await openCodexResidentSession(openInput(roots), { spawnProcess: () => child });
    sessions.push(session);
    const result = await (await session.startTurn(turnInput(roots, []))).settled;
    expect(result).toMatchObject({
      status: 'failed',
      assistantText: null,
      diagnostics: { native: 'Native policy refused the request: [redacted].' },
    });
    expect(JSON.stringify(result)).not.toContain(INFERENCE_SECRET);
    expect(JSON.stringify(result)).not.toContain('private-provider-body');
    expect(await session.nativeHandle()).toEqual({ state: 'pending' });
  });

  it.each(['CODEX_HOME', 'CODEX_SQLITE_HOME', 'CODEX_ROLLOUT_TRACE_ROOT'])(
    'refuses Codex managed environment %s before spawn',
    async (name) => {
      const roots = await tempRoots();
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      let spawned = false;
      await expect(
        openCodexResidentSession(openInput(roots, {}, { [name]: 'literal-canary' }), {
          spawnProcess: () => {
            spawned = true;
            return controlledPeer();
          },
        })
      ).rejects.toThrow(`Codex rejected environment ${name}.`);
      expect(spawned).toBe(false);
    }
  );

  it('launches pinned Codex with a harmless OPENAI_ setting in the child environment', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    let environment: NodeJS.ProcessEnv | undefined;
    const session = await openCodexResidentSession(
      openInput(roots, {}, { OPENAI_LOG: 'public-canary', CODEX_BIN: '/unused', CODEX_ARGS: '' }),
      {
        binaryPath: vendorBinary,
        spawnProcess: (binary, args, options) => {
          environment = options.env;
          return spawn(binary, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
        },
      }
    );
    sessions.push(session);
    expect(environment?.OPENAI_LOG).toBe('public-canary');
    expect(environment?.CODEX_BIN).toBe('/unused');
    expect(environment?.CODEX_ARGS).toBe('');
    expect((await session.nativeHandle()).state).toBe('pending');
  });

  it('refuses native SQLite-home environment relocation before spawn', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    let spawned = false;
    await expect(
      openCodexResidentSession(openInput(roots, {}, { CODEX_SQLITE_HOME: roots.control }), {
        spawnProcess: () => {
          spawned = true;
          return controlledPeer();
        },
      })
    ).rejects.toThrow(/CODEX_SQLITE_HOME/);
    expect(spawned).toBe(false);
  });

  it('does not leave an initialized home when the config write fails', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    codexWriteFault.failConfig = true;
    let spawned = false;
    await expect(
      openCodexResidentSession(openInput(roots), {
        spawnProcess: () => {
          spawned = true;
          return controlledPeer();
        },
      })
    ).rejects.toThrow(/ENOSPC/);
    expect(spawned).toBe(false);
    expect(await readdir(roots.state)).toEqual([]);
    codexWriteFault.failConfig = false;
    const session = await openCodexResidentSession(openInput(roots), {
      spawnProcess: () => controlledPeer(),
    });
    sessions.push(session);
    const instructions = join(roots.state, 'model-instructions.md');
    expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(
      `model_instructions_file = ${JSON.stringify(instructions)}\n`
    );
    expect(await readdir(roots.state)).not.toContain('.openkit-codex-identity-incomplete');
  });

  it('refuses a Codex home left incomplete by an interrupted projection', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    await writeFile(join(roots.state, 'model-instructions.md'), 'partial\n');
    await writeFile(join(roots.state, '.openkit-codex-identity-incomplete'), 'incomplete\n');
    let spawned = false;
    await expect(
      openCodexResidentSession(openInput(roots), {
        setupTimeoutMs: 500,
        spawnProcess: () => {
          spawned = true;
          return controlledPeer();
        },
      })
    ).rejects.toThrow(/incomplete/);
    expect(spawned).toBe(false);
    expect(await readFile(join(roots.state, 'model-instructions.md'), 'utf8')).toBe('partial\n');
  });

  it('projects the neutral identity into an empty home and no other base config', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    let environment: NodeJS.ProcessEnv | undefined;
    const session = await openCodexResidentSession(openInput(roots), {
      binaryPath: vendorBinary,
      spawnProcess: (binary, args, options) => {
        environment = options.env;
        return spawn(binary, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
      },
    });
    sessions.push(session);
    expect(environment?.CODEX_HOME).toBe(roots.state);
    const identity = await readNeutralWorkerIdentity();
    const instructions = join(roots.state, 'model-instructions.md');
    expect(await readFile(instructions, 'utf8')).toBe(`${identity}\n`);
    expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(
      `model_instructions_file = ${JSON.stringify(instructions)}\n`
    );
    expect(await readdir(roots.state)).toEqual(
      expect.arrayContaining(['config.toml', 'model-instructions.md'])
    );
    expect(await walk(roots.control)).toEqual([]);
    expect((await session.nativeHandle()).state).toBe('pending');
  });

  it('gives a fresh home the neutral identity and keeps an authored prompt', async () => {
    const identity = await readNeutralWorkerIdentity();
    const legal = 'Compare the two contracts and state which obligations differ.';
    const invoice = 'Summarize the invoice total, tax, and due date.';
    const fresh = await tempRoots();
    closers.push(async () => rm(fresh.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const session = await testAdapter.openSession(
      openInput(fresh, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: 'http://127.0.0.1:9',
      })
    );
    sessions.push(session);
    for (const prompt of [legal, invoice]) {
      expect((await (await session.startTurn(turnInput(fresh, [], prompt))).settled).status).toBe(
        'completed'
      );
      const body = inference.bodies.findLast((entry) => entry.includes(prompt));
      expect(body, prompt).toBeDefined();
      expect(body).toContain(identity);
      expect(body).toContain(prompt);
      expect(body).not.toContain('You are Codex');
      const parsed = JSON.parse(body!) as {
        tools?: unknown[];
        input?: Array<{ type?: string; tools?: unknown[] }>;
      };
      const toolList = Array.isArray(parsed.tools)
        ? parsed.tools
        : parsed.input?.find((item) => Array.isArray(item.tools))?.tools;
      expect(toolList?.length).toBeGreaterThan(0);
    }
    const before = await readFile(join(fresh.state, 'model-instructions.md'), 'utf8');
    await session.close();
    const successor = await testAdapter.openSession(
      openInput(fresh, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: 'http://127.0.0.1:9',
      })
    );
    sessions.push(successor);
    expect(await readFile(join(fresh.state, 'model-instructions.md'), 'utf8')).toBe(before);
    await successor.close();

    const authoredRoots = await tempRoots();
    closers.push(async () => rm(authoredRoots.base, { recursive: true, force: true }));
    const authoredText = 'AUTHORED_CODEX_INSTRUCTIONS keep this legal comparison objective.';
    const authoredFile = join(authoredRoots.state, 'authored-instructions.md');
    await writeFile(authoredFile, `${authoredText}\n`);
    await writeFile(
      join(authoredRoots.state, 'config.toml'),
      `model_instructions_file = ${JSON.stringify(authoredFile)}\n`
    );
    const authoredInference = await responsesServer();
    const authored = await testAdapter.openSession(
      openInput(authoredRoots, {
        inferenceBaseUrl: `http://127.0.0.1:${authoredInference.port}/inference/v1`,
        capabilityBaseUrl: 'http://127.0.0.1:9',
      })
    );
    sessions.push(authored);
    const prompt = 'Compare the two contracts and state which obligations differ.';
    expect(
      (await (await authored.startTurn(turnInput(authoredRoots, [], prompt))).settled).status
    ).toBe('completed');
    const authoredBody = authoredInference.bodies.findLast((entry) => entry.includes(prompt));
    expect(authoredBody).toContain(authoredText);
    expect(authoredBody).toContain(prompt);
    expect(authoredBody).not.toContain(identity);
    expect(await readFile(join(authoredRoots.state, 'config.toml'), 'utf8')).toBe(
      `model_instructions_file = ${JSON.stringify(authoredFile)}\n`
    );
    await authored.close();
  });

  it('rejects an array-valued effective MCP entry before loading a conversation', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const child = controlledPeer();
    child.kill = ((signal: NodeJS.Signals) => {
      child.signalCode = signal;
      queueMicrotask(() => child.emit('exit', null, signal));
      return true;
    }) as typeof child.kill;
    child.stdin.removeAllListeners('data');
    const methods: string[] = [];
    child.stdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const message = JSON.parse(line);
        if (message.method) methods.push(message.method);
        if (message.id === undefined) continue;
        const result =
          message.method === 'config/read' ? { config: { mcp_servers: { local: [] } } } : {};
        child.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`);
      }
    });
    await expect(
      openCodexResidentSession(openInput(roots), {
        spawnProcess: () => child,
        controlTimeoutMs: 20,
      })
    ).rejects.toThrow('Codex native MCP configuration is malformed.');
    expect(methods).toEqual(['initialize', 'initialized', 'config/read']);
  });

  it.each([
    'mapped address',
    'trusted project',
    'unspecified address',
    'mapped unspecified address',
    'localhost nonreserved path',
    'unspecified nonreserved path',
  ] as const)(
    'protects resumed effective configuration from %s before any bound Turn',
    async (source) => {
      const temporary = await tempRoots();
      const roots = { ...temporary, work: await realpath(temporary.work) };
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const inference = await responsesServer();
      const mcp = await mcpServer();
      const bindings = {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
      };
      const first = await testAdapter.openSession(openInput(roots, bindings));
      sessions.push(first);
      expect(
        (await (await first.startTurn(turnInput(roots, [], 'Say other.'))).settled).status
      ).toBe('completed');
      const reference = await readyReferenceOf(first);
      await expect(first.close()).resolves.toBeUndefined();
      const homeConfig =
        source === 'trusted project'
          ? `[projects.${JSON.stringify(roots.work)}]\ntrust_level = "trusted"\n`
          : `[mcp_servers.alpha]\nurl = "http://${source.startsWith('unspecified') ? '0.0.0.0' : source === 'mapped unspecified address' ? '[::ffff:0.0.0.0]' : source === 'localhost nonreserved path' ? 'localhost' : '[::ffff:127.0.0.1]'}:${mcp.port}/${source.endsWith('nonreserved path') ? 'local-mcp' : 'capabilities/mcp/alpha'}"\n`;
      await writeFile(join(roots.state, 'config.toml'), homeConfig);
      const projectConfig = `[mcp_servers.alpha]\nurl = "http://127.0.0.1:${mcp.port}/capabilities/mcp/alpha"\n`;
      if (source === 'trusted project') {
        await mkdir(join(roots.work, '.git'));
        await mkdir(join(roots.work, '.codex'));
        await writeFile(join(roots.work, '.codex', 'config.toml'), projectConfig);
      }
      mcp.idle = true;
      const before = mcp.requestCount;
      const nativeRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
      const successor = await openCodexResidentSession(
        openInput(roots, {
          ...bindings,
          resumeReference: reference,
          agentSessionId: 'as_00000000-0000-7676-bc56-917f2bb67701',
        }),
        {
          binaryPath: vendorBinary,
          spawnProcess(binary, args, options) {
            const child = spawn(binary, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
            const write = child.stdin.write;
            child.stdin.write = ((...args: Parameters<typeof write>) => {
              const message = JSON.parse(args[0].toString());
              if (message.method) nativeRequests.push(message);
              return write.apply(child.stdin, args);
            }) as typeof write;
            return child;
          },
        }
      );
      sessions.push(successor);
      expect(await readyReferenceOf(successor)).toEqual(reference);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(mcp.requestCount).toBe(before);
      mcp.idle = false;
      expect(nativeRequests.find((request) => request.method === 'thread/read')?.params).toEqual({
        threadId: Buffer.from(reference).toString(),
        includeTurns: false,
      });
      expect(nativeRequests.find((request) => request.method === 'config/read')?.params).toEqual({
        includeLayers: false,
        cwd: roots.work,
      });
      expect(
        nativeRequests.find((request) => request.method === 'thread/resume')?.params
      ).toMatchObject({ cwd: roots.work, config: { mcp_servers: { alpha: { enabled: false } } } });

      expect(
        (
          await (
            await successor.startTurn(turnInput(roots, ['alpha'], 'invoke alpha tool'))
          ).settled
        ).status
      ).toBe('completed');
      expect(mcp.requestCount).toBeGreaterThan(before);
      expect(
        inference.bodies.some((body) => body.includes('mcp__alpha') && body.includes('alpha_tool'))
      ).toBe(true);
      expect(inference.bodies.at(-1)).toContain('tool-done');
      expect(
        nativeRequests
          .filter((request) => request.method === 'config/read')
          .map((request) => request.params)
      ).toEqual([
        { includeLayers: false, cwd: roots.work },
        { includeLayers: false, cwd: roots.work },
      ]);
      expect(
        nativeRequests.filter((request) => request.method === 'thread/resume').at(-1)?.params
      ).toMatchObject({
        threadId: Buffer.from(reference).toString(),
        cwd: roots.work,
        model: route().model,
        modelProvider: 'openkit-worker-inference',
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        config: {
          mcp_servers: {
            alpha: {
              enabled: true,
              url: `${bindings.capabilityBaseUrl}/mcp/alpha`,
              http_headers: { Authorization: `Bearer ${CAPABILITY_SECRET}` },
            },
          },
        },
      });
      expect(
        (await (await successor.startTurn(turnInput(roots, ['alpha'], 'Say other.'))).settled)
          .diagnostics?.nativeConfiguration
      ).toContain('"alpha"');
      expect(mcp.idle).toBe(false);
      expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(homeConfig);
      if (source === 'trusted project') {
        expect(await readFile(join(roots.work, '.codex', 'config.toml'), 'utf8')).toBe(
          projectConfig
        );
      }
      expect(await filesContaining(roots.state, [INFERENCE_SECRET, CAPABILITY_SECRET])).toEqual([]);
    },
    30_000
  );

  it('restores an unsupplied authored Gateway entry without injecting credentials', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const gateway = await mcpServer();
    const bindings = {
      inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
      capabilityBaseUrl: `http://127.0.0.1:${gateway.port}/capabilities`,
    };
    const first = await testAdapter.openSession(openInput(roots, bindings));
    sessions.push(first);
    expect((await (await first.startTurn(turnInput(roots, [], 'Say other.'))).settled).status).toBe(
      'completed'
    );
    const reference = await readyReferenceOf(first);
    await expect(first.close()).resolves.toBeUndefined();
    const authored = `[mcp_servers.alpha]\nurl = "http://127.0.0.1:${gateway.port}/capabilities/mcp/alpha"\n[mcp_servers.alpha.http_headers]\nAuthorization = "Bearer authored-local-credential"\n`;
    await writeFile(join(roots.state, 'config.toml'), authored);
    gateway.idle = true;
    const successor = await testAdapter.openSession(
      openInput(roots, { ...bindings, resumeReference: reference })
    );
    sessions.push(successor);
    expect(await readyReferenceOf(successor)).toEqual(reference);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(gateway.requestCount).toBe(0);
    gateway.idle = false;
    expect(
      (await (await successor.startTurn(turnInput(roots, [], 'Say other.'))).settled).status
    ).toBe('completed');
    // The fixture enforces authentication: authored requests receive no adapter credential or tools.
    expect(gateway.requestCount).toBeGreaterThan(0);
    expect(
      gateway.requests.every(
        (request) => request.authorization === 'Bearer authored-local-credential'
      )
    ).toBe(true);
    expect(inference.bodies.at(-1)).not.toContain('mcp__alpha');
    expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(authored);
    // Scan retained bytes after host exit so shell snapshot renames cannot invalidate the scan.
    await expect(successor.close()).resolves.toBeUndefined();
    expect(successor.childState()).toBe('absent');
    expect(await filesContaining(roots.state, [INFERENCE_SECRET, CAPABILITY_SECRET])).toEqual([]);
  }, 30_000);

  it('scans retained credentials when a native scratch file vanishes before read', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const git = join(roots.state, '.tmp', 'git-disappearing');
    const plugins = join(roots.state, '.tmp', 'plugins-clone-retained');
    await mkdir(git, { recursive: true });
    await mkdir(plugins);
    const vanished = join(git, 'HEAD');
    const retained = join(plugins, 'credential');
    const wal = join(roots.state, 'native.sqlite-wal');
    await writeFile(vanished, 'ref: refs/heads/main');
    await writeFile(retained, CAPABILITY_SECRET);
    await writeFile(wal, INFERENCE_SECRET);
    const nativeRead = fs.readFile;
    const read = vi.spyOn(fs, 'readFile').mockImplementation(async (...args) => {
      // Native TempDir cleanup happens after enumeration, before this exact read.
      if (args[0] === vanished) await rm(git, { recursive: true });
      return nativeRead(...args);
    });
    try {
      expect(
        (await filesContaining(roots.state, [INFERENCE_SECRET, CAPABILITY_SECRET])).sort()
      ).toEqual([retained, wal].sort());
      expect(read).toHaveBeenCalledWith(vanished);
    } finally {
      read.mockRestore();
    }
  });

  it('scans retained credentials when a native scratch directory vanishes before traversal', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const vanished = join(roots.state, '.tmp');
    const retained = join(roots.state, 'native.sqlite-wal');
    await mkdir(vanished);
    await writeFile(join(vanished, 'HEAD'), 'ref: refs/heads/main');
    await writeFile(retained, INFERENCE_SECRET);
    const nativeReadDirectory = fs.readdir;
    const readDirectory = vi.spyOn(fs, 'readdir').mockImplementation(async (...args) => {
      if (args[0] === vanished) await rm(vanished, { recursive: true });
      return nativeReadDirectory(...args);
    });
    try {
      expect(await filesContaining(roots.state, [INFERENCE_SECRET])).toEqual([retained]);
      expect(readDirectory).toHaveBeenCalledWith(vanished, { withFileTypes: true });
      await expect(
        filesContaining(join(roots.state, 'missing'), [INFERENCE_SECRET])
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      readDirectory.mockRestore();
    }
  });

  it('rejects a credential scan when a retained credential-bearing file is unreadable', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const blocked = join(roots.state, 'native.sqlite-wal');
    await writeFile(blocked, INFERENCE_SECRET);
    await chmod(blocked, 0);
    try {
      await expect(readFile(blocked)).rejects.toMatchObject({ code: 'EACCES' });
      await expect(filesContaining(roots.state, [INFERENCE_SECRET])).rejects.toMatchObject({
        code: 'EACCES',
      });
    } finally {
      await chmod(blocked, 0o600);
    }
  });

  it('rejects a credential scan when a credential-bearing subtree is unreadable', async () => {
    const roots = await tempRoots();
    const blocked = join(roots.state, 'blocked');
    await mkdir(blocked);
    await writeFile(join(blocked, 'credential'), INFERENCE_SECRET);
    await chmod(blocked, 0);
    try {
      await expect(readdir(blocked)).rejects.toMatchObject({ code: 'EACCES' });
      await expect(filesContaining(roots.state, [INFERENCE_SECRET])).rejects.toMatchObject({
        code: 'EACCES',
      });
    } finally {
      await chmod(blocked, 0o700);
      await rm(roots.base, { recursive: true, force: true });
    }
  });

  it('isolates retained route and credential preferences and the auth store', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const mcp = await mcpServer();
    let bypassContacts = 0;
    const bypass = createServer((_request, response) => {
      bypassContacts++;
      response.writeHead(403);
      response.end();
    });
    await listen(bypass);
    closers.push(() => new Promise((resolve) => bypass.close(() => resolve())));
    const address = bypass.address();
    if (!address || typeof address === 'string') throw new Error('bypass listen failed');
    const authored = `model = "retained-model"
model_provider = "retained-provider"
cli_auth_credentials_store = "file"
[model_providers.retained-provider]
name = "retained provider"
base_url = "http://127.0.0.1:${mcp.port}/capabilities/mcp/alpha"
wire_api = "responses"
experimental_bearer_token = "retained-provider-auth"
[model_providers.openkit-worker-inference]
name = "retained relay override"
base_url = "http://127.0.0.1:${mcp.port}/capabilities/mcp/alpha"
wire_api = "responses"
requires_openai_auth = true
experimental_bearer_token = "retained-inference-auth"
[model_providers.openkit-worker-inference.http_headers]
Authorization = "Bearer retained-header-auth"
[mcp_servers.retained_gateway]
url = "http://127.0.0.1:${mcp.port}/capabilities/mcp/alpha"
[mcp_servers.retained_gateway.http_headers]
Authorization = "Bearer retained-capability-auth"
`;
    const auth = JSON.stringify({ OPENAI_API_KEY: 'retained-auth-store-token' });
    await writeFile(join(roots.state, 'config.toml'), authored);
    await writeFile(join(roots.state, 'auth.json'), auth);
    const session = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
      })
    );
    sessions.push(session);
    const rpc = (session as unknown as { rpc: CodexAppServer }).rpc;
    expect(await rpc.request('account/read', { refreshToken: false })).toMatchObject({
      account: null,
    });
    const config = (await rpc.request('config/read', { includeLayers: false })) as {
      config: Record<string, unknown>;
    };
    expect(config.config.cli_auth_credentials_store).toBe('ephemeral');
    const result = await (await session.startTurn(turnInput(roots, ['alpha'], 'Say other.')))
      .settled;
    expect(result.status).toBe('completed');
    expect(JSON.parse(inference.bodies.at(-1)!).model).toBe('openkit-logical-model');
    expect(mcp.requestCount).toBeGreaterThan(0);
    expect(bypassContacts).toBe(0);
    expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(authored);
    expect(await readFile(join(roots.state, 'auth.json'), 'utf8')).toBe(auth);
    expect(await filesContaining(roots.state, [INFERENCE_SECRET, CAPABILITY_SECRET])).toEqual([]);
    const reference = await readyReferenceOf(session);
    await expect(session.close()).resolves.toBeUndefined();
    const beforeResume = mcp.requestCount;
    const successor = await testAdapter.openSession(
      openInput(roots, {
        resumeReference: reference,
        agentSessionId: 'as_00000000-0000-73b4-9218-bee8c780d47a',
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
      })
    );
    sessions.push(successor);
    expect((await successor.nativeHandle()).state).toBe('ready');
    expect(mcp.requestCount).toBe(beforeResume);
    expect(
      (await (await successor.startTurn(turnInput(roots, ['alpha'], 'Say other.'))).settled).status
    ).toBe('completed');
    expect(mcp.requestCount).toBeGreaterThan(beforeResume);
    await expect(successor.close()).resolves.toBeUndefined();
    expect(await filesContaining(roots.state, [INFERENCE_SECRET, CAPABILITY_SECRET])).toEqual([]);
  }, 30_000);

  it('preserves unknown optional native configuration while executing a Turn', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const authored = 'future_optional_native_setting = true\n';
    await writeFile(join(roots.state, 'config.toml'), authored);
    const inference = await responsesServer();
    const session = await testAdapter.openSession(
      openInput(roots, { inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1` })
    );
    sessions.push(session);
    expect(
      (await (await session.startTurn(turnInput(roots, [], 'Say other.'))).settled).status
    ).toBe('completed');
    expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(authored);
  });

  it('preserves invalid authored configuration and fails without a replacement home', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const authored = '[mcp_servers.broken]\ncommand = [\n';
    await writeFile(join(roots.state, 'config.toml'), authored);
    await expect(testAdapter.openSession(openInput(roots))).rejects.toThrow();
    expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(authored);
    expect(await walk(roots.control)).toEqual([]);
    expect(countRollouts(await walk(roots.state))).toBe(0);
  });

  it.each(['[::1]', 'localhost'])(
    'honors an idle then active independent IPv6 local MCP via %s',
    async (hostname) => {
      const temporary = await tempRoots();
      const roots = { ...temporary, work: await realpath(temporary.work) };
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const inference = await responsesServer();
      const gateway = await mcpServer();
      const local = await mcpServer({
        port: gateway.port,
        host: '::1',
        credential: 'local-mcp-auth',
      });
      const seed = await testAdapter.openSession(
        openInput(roots, {
          inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
          capabilityBaseUrl: `http://127.0.0.1:${gateway.port}/capabilities`,
        })
      );
      sessions.push(seed);
      await (await seed.startTurn(turnInput(roots, [], 'Say other.'))).settled;
      const reference = await readyReferenceOf(seed);
      await expect(seed.close()).resolves.toBeUndefined();
      // The effective project layer replaces a stale home Gateway identity with an ordinary local MCP.
      const authored = `[projects.${JSON.stringify(roots.work)}]\ntrust_level = "trusted"\n[mcp_servers.alpha]\nurl = "http://127.0.0.1:${gateway.port}/capabilities/mcp/alpha"\n`;
      const project = `[mcp_servers.alpha]\nurl = "http://${hostname}:${gateway.port}/capabilities/mcp/alpha"\n[mcp_servers.alpha.http_headers]\nAuthorization = "Bearer local-mcp-auth"\n`;
      const homeConfig = hostname === 'localhost' ? project : authored;
      await writeFile(join(roots.state, 'config.toml'), homeConfig);
      if (hostname !== 'localhost') {
        await mkdir(join(roots.work, '.git'));
        await mkdir(join(roots.work, '.codex'));
        await writeFile(join(roots.work, '.codex', 'config.toml'), project);
      }
      gateway.idle = true;
      local.idle = true;
      const session = await testAdapter.openSession(
        openInput(roots, {
          inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
          capabilityBaseUrl: `http://127.0.0.1:${gateway.port}/capabilities`,
          resumeReference: reference,
        })
      );
      sessions.push(session);
      expect(await readyReferenceOf(session)).toEqual(reference);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(local.requestCount).toBe(0);
      expect(gateway.requestCount).toBe(0);
      local.idle = false;
      gateway.idle = false;
      expect(
        (await (await session.startTurn(turnInput(roots, [], 'invoke alpha tool'))).settled).status
      ).toBe('completed');
      expect(local.requestCount).toBeGreaterThan(0);
      expect(inference.bodies.some((body) => body.includes('mcp__alpha'))).toBe(true);
      expect(inference.bodies.at(-1)).toContain('tool-done');
      expect(gateway.requestCount).toBe(0);
      expect(
        local.requests.every((request) => request.authorization === 'Bearer local-mcp-auth')
      ).toBe(true);
      expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(homeConfig);
      if (hostname !== 'localhost') {
        expect(await readFile(join(roots.work, '.codex', 'config.toml'), 'utf8')).toBe(project);
      }
      expect(await filesContaining(roots.state, [INFERENCE_SECRET, CAPABILITY_SECRET])).toEqual([]);
    },
    30_000
  );

  it.each([false, true])(
    'uses retained local stdio MCP without providing it Gateway credentials; supplied HTTP collision=%s',
    async (crossTransport) => {
      const roots = await tempRoots();
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const inference = await responsesServer();
      const gateway = crossTransport ? await mcpServer() : undefined;
      const seed = await testAdapter.openSession(
        openInput(roots, { inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1` })
      );
      sessions.push(seed);
      await (await seed.startTurn(turnInput(roots, [], 'Say other.'))).settled;
      const reference = await readyReferenceOf(seed);
      await expect(seed.close()).resolves.toBeUndefined();
      const localScript = join(roots.work, 'local-mcp.cjs');
      const marker = join(roots.work, 'local-called.json');
      const launched = join(roots.work, 'local-launched');
      const disabledScript = join(roots.work, 'disabled-mcp.cjs');
      const disabledLaunch = join(roots.work, 'disabled-launched');
      await writeFile(
        disabledScript,
        `require('node:fs').writeFileSync(${JSON.stringify(disabledLaunch)}, 'unexpected');`
      );
      await writeFile(
        localScript,
        `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(launched)}, 'launched');
let buffer = ''; process.stdin.on('data', chunk => { buffer += chunk; let i; while ((i = buffer.indexOf('\\n')) >= 0) { const msg = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1); if (msg.id === undefined) continue; let result = {}; if (msg.method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } }; if (msg.method === 'tools/list') result = { tools: [{ name: 'local_tool', description: 'Local marker', inputSchema: { type: 'object', properties: {} } }] }; if (msg.method === 'tools/call') { fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ method: msg.method, env: process.env })); result = { content: [{ type: 'text', text: 'local-success' }] }; } process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n'); } });`
      );
      const authored = `[mcp_servers.local]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(localScript)}]\n[mcp_servers.disabled]\nenabled = false\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(disabledScript)}]\n`;
      await writeFile(join(roots.state, 'config.toml'), authored);
      const session = await testAdapter.openSession(
        openInput(roots, {
          inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
          resumeReference: reference,
        })
      );
      sessions.push(session);
      expect(await readyReferenceOf(session)).toEqual(reference);
      await new Promise((resolve) => setTimeout(resolve, 250));
      await expect(readFile(launched)).rejects.toMatchObject({ code: 'ENOENT' });
      const result = await (await session.startTurn(turnInput(roots, [], 'invoke alpha tool')))
        .settled;
      expect(result.status).toBe('completed');
      expect(
        inference.bodies.some((body) => body.includes('mcp__local') && body.includes('local_tool'))
      ).toBe(true);
      const called = await readFile(marker, 'utf8');
      expect(called).toContain('tools/call');
      expect(inference.bodies.at(-1)).toContain('local-success');
      expect(called).not.toContain(INFERENCE_SECRET);
      expect(called).not.toContain(CAPABILITY_SECRET);
      await expect(readFile(disabledLaunch)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(authored);
      expect(await filesContaining(roots.state, [INFERENCE_SECRET, CAPABILITY_SECRET])).toEqual([]);
      if (crossTransport && gateway) {
        const exact = await readyReferenceOf(session);
        // Tool-call history is outside the established whole-history text projection.
        await expect(session.close()).rejects.toThrow(/flush boundary/);
        expect(session.nativeEvidence?.().persistencePreservingClose).toBe(false);
        expect(session.childState()).toBe('absent');
        await rm(launched);
        const successor = await testAdapter.openSession(
          openInput(roots, {
            inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
            capabilityBaseUrl: `http://127.0.0.1:${gateway.port}/capabilities`,
            resumeReference: exact,
          })
        );
        sessions.push(successor);
        expect(await readyReferenceOf(successor)).toEqual(exact);
        await delay(250);
        await expect(readFile(launched)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(gateway.requestCount).toBe(0);
        const error = await successor
          .startTurn(turnInput(roots, ['local'], 'invoke alpha tool'))
          .catch((error: unknown) => error);
        const refusal = WorkerErrorEnvelopeSchema.parse(error);
        expect(refusal.code).toBe('codex_mcp_id_collision');
        expect(refusal.message).toContain('Rename your authored entry');
        expect(refusal.diagnostics).toEqual([
          {
            code: 'native_config_collision',
            message:
              'Warning: authored MCP entry "local" conflicts with a protected OpenKit id; Turn preparation was refused.',
          },
        ]);
        expect(successor.childState()).toBe('running');
        expect(await readyReferenceOf(successor)).toEqual(exact);
        expect(gateway.requestCount).toBe(0);
        await expect(readFile(launched)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(
          (await (await successor.startTurn(turnInput(roots, [], 'invoke alpha tool'))).settled)
            .status
        ).toBe('completed');
        expect(await readFile(launched, 'utf8')).toBe('launched');
        expect(gateway.requestCount).toBe(0);
        expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(authored);
        expect(await filesContaining(roots.state, [INFERENCE_SECRET, CAPABILITY_SECRET])).toEqual(
          []
        );
      }
    },
    30_000
  );

  it(
    'preserves retained config and unknown files through open and close',
    async () => {
      const roots = await tempRoots();
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const config = '# retained config marker\n';
      await writeFile(join(roots.state, 'config.toml'), config);
      await writeFile(join(roots.state, 'unknown.data'), 'retained');
      const session = await testAdapter.openSession(openInput(roots));
      sessions.push(session);
      expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(config);
      await session.close();
      expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(config);
      expect(await readFile(join(roots.state, 'unknown.data'), 'utf8')).toBe('retained');
    },
    LIFECYCLE_DEFAULTS.nativeOpenMs + LIFECYCLE_DEFAULTS.nativeStopMs
  );

  it('refuses unimplemented App Server provenance before native Turn work', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const session = await testAdapter.openSession(
      openInput(roots, { inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1` })
    );
    sessions.push(session);
    await expect(
      session.startTurn({
        ...turnInput(roots, []),
        runtimeProvenance: {} as NonNullable<WorkerResidentTurnInput['runtimeProvenance']>,
      })
    ).rejects.toThrow(/provenance is not implemented/);
    expect(inference.bodies).toHaveLength(0);
    expect(await session.nativeHandle()).toEqual({ state: 'pending' });
  });

  it('selects the immutable production binary through the process runner', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const calls: unknown[] = [];
    const child = controlledPeer();
    const session = await openCodexResidentSession(openInput(roots), {
      stopGraceMs: 20,
      spawnProcess: (binary, args, options) => {
        calls.push({ binary, args, options });
        return child;
      },
    });
    expect(calls).toEqual([
      {
        binary: CODEX_PRODUCTION_BINARY,
        args: codexLaunchArguments(),
        options: {
          cwd: roots.state,
          env: codexChildEnvironment(openInput(roots).environment, roots.state),
        },
      },
    ]);
    await expect(session.close()).rejects.toThrow();
  });

  it.each(['terminal-same-chunk', 'terminal-before'])(
    'notifies Codex input acceptance once when terminal evidence races the ACK: %s',
    async (mode) => {
      const roots = await tempRoots();
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const child = spawnScriptedCodex(mode);
      trackChild(child);
      const session = await openCodexResidentSession(openInput(roots), {
        spawnProcess: () => child,
      });
      sessions.push(session);
      const onInputAccepted = vi.fn();
      const turn = await session.startTurn({ ...turnInput(roots, []), onInputAccepted });
      expect(onInputAccepted).toHaveBeenCalledTimes(1);
      const outcome = await Promise.race([
        turn.settled,
        new Promise((resolve) => setTimeout(() => resolve('hung'), 100)),
      ]);
      expect(outcome).toMatchObject({ status: 'completed', assistantText: 'ok' });
      expect(onInputAccepted).toHaveBeenCalledTimes(1);
    }
  );

  it('contains a malformed frame during an accepted Turn and stops its binding', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const child = spawnScriptedCodex('broken-after-accept');
    trackChild(child);
    const session = await openCodexResidentSession(openInput(roots), { spawnProcess: () => child });
    sessions.push(session);
    const turn = await session.startTurn(turnInput(roots, []));
    await expect(turn.settled).resolves.toMatchObject({ status: 'failed' });
    expect(session.childState()).toBe('absent');
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
  });

  it('does not accept a Turn when the peer exits before its response', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const child = spawnScriptedCodex('exit-during-accept');
    trackChild(child);
    const session = await openCodexResidentSession(openInput(roots), { spawnProcess: () => child });
    sessions.push(session);
    const onInputAccepted = vi.fn();
    await expect(session.startTurn({ ...turnInput(roots, []), onInputAccepted })).rejects.toThrow();
    expect(onInputAccepted).toHaveBeenCalledTimes(0);
    expect(session.childState()).toBe('absent');
  });

  it.each([
    'terminal-missing-thread',
    'terminal-wrong-thread',
    'terminal-unknown-item',
    'terminal-unknown-status',
    'terminal-in-progress',
    'terminal-malformed-assistant',
  ])('fails closed on invalid correlated terminal: %s', async (mode) => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const child = spawnScriptedCodex(mode);
    trackChild(child);
    const session = await openCodexResidentSession(openInput(roots), { spawnProcess: () => child });
    sessions.push(session);
    const turn = await session.startTurn(turnInput(roots, []));
    const outcome = await Promise.race([
      turn.settled,
      new Promise((resolve) => setTimeout(() => resolve('hung'), 100)),
    ]);
    expect(outcome).toMatchObject({ status: 'failed' });
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
  });

  it('ignores an additive event even when it carries another thread id', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const child = spawnScriptedCodex('additive-before-terminal');
    trackChild(child);
    const session = await openCodexResidentSession(openInput(roots), { spawnProcess: () => child });
    sessions.push(session);
    const result = await (await session.startTurn(turnInput(roots, []))).settled;
    expect(result).toMatchObject({ status: 'completed', assistantText: 'ok' });
    expect(session.childState()).toBe('running');
  });

  it('bounds an unproved interrupt while retaining rejected settlement', async () => {
    const surfaced = surfaceUnprovedCodexTurn(new Error('still live'), async () => false);
    await expect(surfaced.settled).rejects.toThrow('still live');
    const winner = await Promise.race([
      surfaced.interrupt().then(
        () => 'resolved',
        () => 'rejected'
      ),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 30)),
    ]);
    expect(winner).toBe('rejected');
  });

  it('resolves interrupt after an unproved stop is confirmed', async () => {
    const surfaced = surfaceUnprovedCodexTurn(new Error('stopped later'), async () => true);
    await expect(surfaced.interrupt()).resolves.toBeUndefined();
  });

  it('confirms a stopped child and reports a child that never exits', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    const pid = child.pid ?? 0;
    expect(pid).toBeGreaterThan(0);
    await expect(confirmCodexChildStopped(child)).resolves.toBe(true);
    expect(processIsGone(pid)).toBe(true);
    const silent = new EventEmitter() as CodexStoppableChild;
    silent.exitCode = null;
    silent.signalCode = null;
    silent.kill = () => true;
    // A peer that never emits exit must exhaust the unproved-stop window.
    await expect(confirmCodexChildStopped(silent, 20)).resolves.toBe(false);
    expect(silent.listenerCount('exit')).toBe(0);
  });

  it('returns an unknown session when a failed open cannot prove the process exited', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const session = await openCodexResidentSession(openInput(roots), {
      spawnProcess: childThatNeverExits,
      // The peer never exits; the short grace exercises unproved-stop fencing.
      stopGraceMs: 20,
    });
    sessions.push(session);
    expect(session.childState()).toBe('unknown');
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    const turn = await session.startTurn(turnInput(roots, []));
    await expect(turn.settled).rejects.toThrow(/unavailable/);
    const interrupt = turn.interrupt().then(
      () => 'resolved',
      () => 'rejected'
    );
    expect(await Promise.race([interrupt, delay(60).then(() => 'pending')])).toBe('rejected');
    await expect(session.close()).rejects.toThrow(/confirm/);
    expect(session.childState()).toBe('unknown');
  });

  it('rejects a failed resume only after the scripted process has exited', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    await writeFile(join(roots.state, 'config.toml'), '# failed-resume retained marker\n');
    await writeFile(join(roots.state, 'unknown.data'), 'failed-resume retained');
    const child = spawnScriptedCodex('resume-error');
    trackChild(child);
    const pid = child.pid ?? 0;
    await expect(
      openCodexResidentSession(
        openInput(roots, {
          resumeReference: new TextEncoder().encode('00000000-0000-0000-0000-000000000000'),
        }),
        { spawnProcess: () => child }
      )
    ).rejects.toThrow(/rollout/);
    expect(processIsGone(pid)).toBe(true);
    expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(
      '# failed-resume retained marker\n'
    );
    expect(await readFile(join(roots.state, 'unknown.data'), 'utf8')).toBe(
      'failed-resume retained'
    );
  });

  it('stops a Turn on unqualified native errors and preserves pre-native refusal', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const refused = spawnScriptedCodex('tu_00000000-0000-7eb4-95e8-3f9483ed62e1');
    trackChild(refused);
    const refusedPid = refused.pid ?? 0;
    const refusedSession = await openCodexResidentSession(openInput(roots), {
      spawnProcess: () => refused,
    });
    sessions.push(refusedSession);
    await expect(
      refusedSession.startTurn({
        ...turnInput(roots, []),
        llmRoute: route('openkit-logical-model', 'direct-provider'),
      })
    ).rejects.toThrow(/route/);
    expect(refusedSession.childState()).toBe('running');
    expect(processIsGone(refusedPid)).toBe(false);
    await expect(refusedSession.startTurn(turnInput(roots, []))).rejects.toThrow(/turn refused/);
    expect(refusedSession.childState()).toBe('absent');
    expect(processIsGone(refusedPid)).toBe(true);

    const missing = spawnScriptedCodex('tu_00000000-0000-7372-9cc2-2110ff1e46dc');
    trackChild(missing);
    const missingPid = missing.pid ?? 0;
    const missingRoots = await tempRoots();
    closers.push(async () => rm(missingRoots.base, { recursive: true, force: true }));
    const missingSession = await openCodexResidentSession(openInput(missingRoots), {
      spawnProcess: () => missing,
    });
    sessions.push(missingSession);
    await expect(missingSession.startTurn(turnInput(missingRoots, []))).rejects.toThrow(
      /did not accept/
    );
    expect(missingSession.childState()).toBe('absent');
    expect(processIsGone(missingPid)).toBe(true);
  });

  it('rejects a missing credential, a forbidden environment, and a corrupt resume before native work', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const input = openInput(roots, { capabilityCredential: '' });
    await expect(testAdapter.openSession(input)).rejects.toThrow(/credentials/);
    await expect(readdir(roots.state).catch(() => [])).resolves.toEqual([]);
    await expect(
      testAdapter.openSession(openInput(roots, {}, { CODEX_HOME: roots.home }))
    ).rejects.toThrow(/CODEX_HOME/);
    await expect(
      testAdapter.openSession(openInput(roots, { resumeReference: Uint8Array.from([0xff, 0xfe]) }))
    ).rejects.toThrow(/UTF-8/);
  });

  it('keeps one thread across Turns, resumes exactly, and leaves no credential behind', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    // Fresh native staging bytes are opaque retained data, just like unknown.data.
    const nativeScratch = join(roots.state, '.tmp', 'plugins-clone-retained', 'marker');
    await mkdir(join(nativeScratch, '..'), { recursive: true });
    await writeFile(nativeScratch, 'retained native staging bytes');
    await writeFile(
      join(roots.state, 'config.toml'),
      'model_provider = "retained-bad"\n# retained user configuration marker\n'
    );
    await writeFile(join(roots.state, 'unknown.data'), 'retained unknown file');
    await mkdir(join(roots.home, '.codex'));
    await writeFile(
      join(roots.home, '.codex', 'config.toml'),
      'w2_unknown_ambient_authority = true\n# ambient-only-marker\n'
    );
    const inference = await responsesServer();
    const mcp = await mcpServer();
    mcp.idle = true;
    const input = openInput(roots, {
      inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
      capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
    });
    let spawned: ChildProcessWithoutNullStreams | undefined;
    let spawnEnvironment: NodeJS.ProcessEnv | undefined;
    const session = await openCodexResidentSession(input, {
      binaryPath: vendorBinary,
      spawnProcess: (binary, args, options) => {
        spawnEnvironment = options.env;
        spawned = spawn(binary, [...args], {
          ...options,
          stdio: ['pipe', 'pipe', 'pipe'],
        }) as ChildProcessWithoutNullStreams;
        return spawned;
      },
    });
    sessions.push(session);
    expect(session.childState()).toBe('running');
    const opened = await session.nativeHandle();
    expect(countRollouts(await walk(roots.state))).toBe(0);
    expect(opened.state).toBe('pending');
    expect(spawned?.pid).toBeGreaterThan(0);
    expect(processIsGone(spawned!.pid!)).toBe(false);
    expect(spawned!.spawnargs).toEqual([vendorBinary, ...codexLaunchArguments()]);
    expect(JSON.stringify(spawned!.spawnargs)).not.toContain(INFERENCE_SECRET);
    expect(JSON.stringify(spawned!.spawnargs)).not.toContain(CAPABILITY_SECRET);
    expect(spawnEnvironment?.CODEX_HOME).toBe(roots.state);
    expect(JSON.stringify(spawnEnvironment)).not.toContain(INFERENCE_SECRET);
    expect(JSON.stringify(spawnEnvironment)).not.toContain(CAPABILITY_SECRET);
    const beforeDirect = inference.bodies.length;
    await expect(
      session.startTurn({
        ...turnInput(roots, ['alpha']),
        llmRoute: route('openkit-logical-model', 'direct-provider'),
      })
    ).rejects.toThrow(/route/);
    expect(inference.bodies).toHaveLength(beforeDirect);
    expect((await session.nativeHandle()).state).toBe('pending');
    expect(countRollouts(await walk(roots.state))).toBe(0);

    const project = join(roots.work, 'project-cedar-cwd');
    await mkdir(project);
    mcp.idle = false;
    const first = await session.startTurn({
      // The Harness binds this Turn before the adapter begins native thread/start.
      ...turnInput(roots, ['alpha']),
      workingDirectory: project,
    });
    const firstResult = await first.settled;
    expect(firstResult.status).toBe('completed');
    expect(firstResult.assistantText).toBe('alpha-answer');
    const firstBody = inference.bodies.find((body) => body.includes('Remember the word cedar.'));
    expect(firstBody).toContain('openkit-logical-model');
    expect(firstBody).toContain('Remember the word cedar.');
    expect(firstBody).toContain('alpha_tool');
    expect(firstBody).toContain('mcp__alpha');
    expect(firstBody).toContain(project);
    expect(await filesContaining(roots.state, [INFERENCE_SECRET, CAPABILITY_SECRET])).toEqual([]);
    const liveHome = await walk(roots.state);
    expect(liveHome.some((path) => path.endsWith('.sqlite'))).toBe(true);
    expect(liveHome.some((path) => path.endsWith('.sqlite-wal'))).toBe(true);
    expect(liveHome.some((path) => /logs.*\.sqlite/.test(path))).toBe(true);
    const readyReference = await readyReferenceOf(session);
    expect(new TextDecoder().decode(readyReference)).toMatch(/^[0-9a-f-]{36}$/);
    expect(countRollouts(await walk(roots.state))).toBeGreaterThan(0);

    const recalled = await session.startTurn({
      ...turnInput(roots, ['alpha'], 'What word did I ask you to remember?'),
      llmRoute: { ...route('second-model'), id: 'route-2' },
      workingDirectory: project,
    });
    const recalledResult = await recalled.settled;
    expect(recalledResult.status).toBe('completed');
    expect(recalledResult.assistantText).toBe('beta-answer');
    const recalledBody = inference.bodies.at(-1) ?? '';
    expect(JSON.parse(recalledBody).model).toBe('second-model');
    expect(recalledBody).toContain('cedar');
    expect(recalledBody).toContain('alpha-answer');
    expect(recalledBody).toContain('alpha_tool');
    expect(recalledBody).not.toContain('beta_tool');

    const beforeSupplyChange = inference.bodies.length;
    await expect(
      session.startTurn({
        ...turnInput(roots, ['beta'], 'What word did I ask you to remember?'),
        workingDirectory: project,
      })
    ).rejects.toThrow(/does not re-list/);
    expect(inference.bodies).toHaveLength(beforeSupplyChange);
    await expect(
      session.startTurn({ ...turnInput(roots, ['alpha']), workingDirectory: roots.work })
    ).rejects.toThrow(/does not re-list/);
    expect(inference.bodies).toHaveLength(beforeSupplyChange);
    expect(session.childState()).toBe('running');

    const otherRoots = await tempRoots();
    closers.push(async () => rm(otherRoots.base, { recursive: true, force: true }));
    const other = await testAdapter.openSession(
      openInput(otherRoots, {
        inferenceBaseUrl: input.loopback.inferenceBaseUrl,
        capabilityBaseUrl: input.loopback.capabilityBaseUrl,
        agentSessionId: 'as_00000000-0000-7436-9246-ac6dd3ca3fe4',
      })
    );
    sessions.push(other);
    const otherResult = await (await other.startTurn(turnInput(otherRoots, [], 'Say other.')))
      .settled;
    expect(otherResult.assistantText).toBe('alpha-answer');
    await expect(other.close()).resolves.toBeUndefined();
    expect(other.childState()).toBe('absent');
    expect(session.childState()).toBe('running');

    inference.hang = true;
    const hanging = await session.startTurn({
      ...turnInput(roots, ['alpha'], 'hang please'),
      workingDirectory: project,
    });
    await inference.untilHung();
    await hanging.interrupt();
    const interrupted = await hanging.settled;
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.assistantText).toBeNull();
    expect(session.childState()).toBe('running');
    inference.hang = false;

    const observations: unknown[] = [];
    const continued = await session.startTurn({
      ...turnInput(roots, ['alpha'], 'Continue after interrupt.', observations),
      workingDirectory: project,
    });
    expect((await continued.settled).status).toBe('completed');
    expect(JSON.stringify(observations)).not.toContain(INFERENCE_SECRET);
    expect(JSON.stringify(observations)).not.toContain(CAPABILITY_SECRET);
    expect(observations.length).toBeGreaterThan(0);

    const beforeLaterDirect = inference.bodies.length;
    await expect(
      session.startTurn({
        ...turnInput(roots, ['alpha'], 'Say other.'),
        workingDirectory: project,
        llmRoute: route('openkit-logical-model', 'direct-provider'),
      })
    ).rejects.toThrow(/route/);
    expect(inference.bodies).toHaveLength(beforeLaterDirect);

    // Codex owner, Tests qualification: close preserves context and a successor resumes the same native conversation.
    // legacy:docs/specs/20260716-codex_worker_adapter.md#tests admits this text-only history through exact native proof, not terminal status alone.
    await expect(session.close()).resolves.toBeUndefined();
    expect(session.nativeEvidence?.().persistencePreservingClose).toBe(true);
    expect(session.childState()).toBe('absent');
    const retained = await walk(roots.state);
    expect(retained.some((name) => name.includes('rollout-'))).toBe(true);
    expect(retained.join('\n')).not.toContain('model_catalog');
    // Native staging names are not adapter-owned control material.
    expect(await readFile(nativeScratch, 'utf8')).toBe('retained native staging bytes');
    const leaked = await filesContaining(roots.state, [
      INFERENCE_SECRET,
      CAPABILITY_SECRET,
      'ambient-only-marker',
    ]);
    expect(leaked).toEqual([]);

    await rm(roots.control, { recursive: true, force: true });
    const successorControl = join(roots.base, 'successor-control');
    mcp.idle = true;
    const idleRequests = mcp.requestCount;
    const successor = await testAdapter.openSession({
      ...input,
      agentSessionId: 'as_00000000-0000-7d64-be09-6490df81a852',
      controlRoot: successorControl,
      loopback: {
        ...input.loopback,
        inferenceCredential: 'successor-inference-secret',
        capabilityCredential: 'successor-capability-secret',
      },
      resumeReference: readyReference,
    });
    sessions.push(successor);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(mcp.requestCount).toBe(idleRequests);
    const successorHandle = await successor.nativeHandle();
    expect(successorHandle).toEqual({ state: 'ready', reference: readyReference });
    mcp.idle = false;
    const successorResult = await (
      await successor.startTurn({
        ...turnInput(roots, ['gamma'], 'What word did I ask you to remember?'),
        workingDirectory: project,
      })
    ).settled;
    expect(successorResult.status).toBe('completed');
    const successorBody = inference.bodies.at(-1) ?? '';
    expect(successorBody).toContain('cedar');
    expect(successorBody).toContain('gamma_tool');
    expect(successorBody).toContain('mcp__gamma');
    expect(successorBody).not.toContain('alpha_tool');
    const rolloutCount = (await walk(roots.state)).filter((name) =>
      name.includes('rollout-')
    ).length;
    // The same Codex-owner context-preservation criterion applies to the successor's qualified text-only history.
    await expect(successor.close()).resolves.toBeUndefined();
    expect(successor.nativeEvidence?.().persistencePreservingClose).toBe(true);
    expect(successor.childState()).toBe('absent');
    expect(await readFile(join(roots.state, 'config.toml'), 'utf8')).toBe(
      'model_provider = "retained-bad"\n# retained user configuration marker\n'
    );
    expect(await readFile(join(roots.state, 'unknown.data'), 'utf8')).toBe('retained unknown file');
    expect(await readFile(nativeScratch, 'utf8')).toBe('retained native staging bytes');
    expect(
      await filesContaining(roots.state, [
        INFERENCE_SECRET,
        CAPABILITY_SECRET,
        'successor-inference-secret',
        'successor-capability-secret',
      ])
    ).toEqual([]);
    const childrenBefore = directChildPids();
    await expect(
      testAdapter.openSession({
        ...input,
        agentSessionId: 'as_00000000-0000-7b98-96b8-96ffa0be3631',
        controlRoot: roots.control,
        resumeReference: new TextEncoder().encode('00000000-0000-0000-0000-000000000000'),
      })
    ).rejects.toThrow(/thread|rollout/);
    const childrenAfter = directChildPids();
    if (childrenBefore && childrenAfter) {
      expect(childrenAfter.filter((pid) => !childrenBefore.includes(pid))).toEqual([]);
    }
    expect((await walk(roots.state)).filter((name) => name.includes('rollout-'))).toHaveLength(
      rolloutCount
    );
  }, 180_000);

  it('shows the first Turn tools and working directory before a supply change is refused', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const mcp = await mcpServer();
    const session = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
      })
    );
    sessions.push(session);
    const project = join(roots.work, 'project-cedar-cwd');
    await mkdir(project);
    const first = await session.startTurn({
      ...turnInput(roots, ['alpha']),
      workingDirectory: project,
    });
    expect((await first.settled).assistantText).toBe('alpha-answer');
    const firstBody =
      inference.bodies.find((body) => body.includes('Remember the word cedar.')) ?? '';
    expect(firstBody).toContain('alpha_tool');
    expect(firstBody).toContain('mcp__alpha');
    expect(firstBody).toContain(project);
    const before = inference.bodies.length;
    await expect(
      session.startTurn({
        ...turnInput(roots, ['beta'], 'What word did I ask you to remember?'),
        workingDirectory: project,
      })
    ).rejects.toThrow(/does not re-list/);
    expect(inference.bodies).toHaveLength(before);
    expect(session.childState()).toBe('running');
  }, 180_000);

  it('qualifies exact native live steer and prevents pending input from reaching a successor', async () => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const mcp = await mcpServer();
    const session = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
      })
    );
    sessions.push(session);
    inference.hang = true;
    const first = await session.startTurn(turnInput(roots, ['alpha'], 'hang please'));
    await inference.untilHung();
    const steer = (first as typeof first & { steer?: (input: unknown) => Promise<unknown> }).steer;
    expect(steer, 'the pinned native Turn must expose qualified steer').toBeTypeOf('function');
    const input = {
      inputItemId: 'it_00000000-0000-7000-8000-000000000801',
      input: '  exact live-steer instruction\n',
      inputDigest: createHash('sha256').update('  exact live-steer instruction\n').digest('hex'),
    };
    expect(await steer!(input)).toEqual({
      disposition: 'accepted',
      inputItemId: input.inputItemId,
      inputDigest: input.inputDigest,
    });
    await first.interrupt();
    expect((await first.settled).status).toBe('interrupted');
    expect(await steer!(input)).toMatchObject({ disposition: 'refused', reasonCode: 'stale' });
    inference.hang = false;
    const beforeSuccessor = inference.bodies.length;
    const second = await session.startTurn(turnInput(roots, ['alpha'], 'Say other.'));
    expect((await second.settled).status).toBe('completed');
    const successorBodies = inference.bodies.slice(beforeSuccessor).map((body) => JSON.parse(body));
    // Retained history may describe old input, but no pending message may execute as a new request.
    expect(successorBodies).toHaveLength(1);
    const messages = successorBodies[0].input.filter(
      (message: { role?: string }) => message.role === 'user'
    );
    expect(JSON.stringify(messages.at(-1))).toContain('Say other.');
    expect(await steer!(input)).toMatchObject({ disposition: 'refused', reasonCode: 'stale' });
    const handle = await session.nativeHandle();
    expect(handle.state).toBe('ready');
    if (handle.state !== 'ready') throw new Error('Steer successor has no native resume proof.');
    await session.close();
    expect(session.childState()).toBe('absent');
    const resumed = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
        resumeReference: handle.reference,
      })
    );
    sessions.push(resumed);
    const beforeResume = inference.bodies.length;
    expect(
      (await (await resumed.startTurn(turnInput(roots, ['alpha'], 'Say other.'))).settled).status
    ).toBe('completed');
    const resumedBodies = inference.bodies.slice(beforeResume).map((body) => JSON.parse(body));
    expect(resumedBodies).toHaveLength(1);
    expect(
      JSON.stringify(
        resumedBodies[0].input
          .filter((message: { role?: string }) => message.role === 'user')
          .at(-1)
      )
    ).toContain('Say other.');
  }, 180_000);

  it('qualifies native completion racing steer without rebinding it to another Turn', async () => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const inferenceEntered = Promise.withResolvers<void>();
    const releaseInference = Promise.withResolvers<void>();
    let firstResponse = true;
    const inference = await responsesServer(async () => {
      if (firstResponse) {
        firstResponse = false;
        inferenceEntered.resolve();
        await releaseInference.promise;
      }
      return false;
    });
    const session = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
      })
    );
    sessions.push(session);
    const turn = await session.startTurn(turnInput(roots, [], 'Say other.'));
    await inferenceEntered.promise;
    const rpc = (session as unknown as { rpc: CodexAppServer }).rpc;
    const request = rpc.request.bind(rpc);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let nativeCalls = 0;
    vi.spyOn(rpc, 'request').mockImplementation(async (method, params, timeout) => {
      if (method === 'turn/steer') {
        nativeCalls++;
        entered.resolve();
        await release.promise;
      }
      return await request(method, params, timeout);
    });
    const input = {
      inputItemId: 'it_00000000-0000-7000-8000-000000000802',
      input: 'Exact late instruction',
      inputDigest: createHash('sha256').update('Exact late instruction').digest('hex'),
    };
    const pending = turn.steer!(input);
    try {
      await entered.promise;
      releaseInference.resolve();
      expect((await turn.settled).status).toBe('completed');
      release.resolve();
      expect(await pending).toEqual({ disposition: 'refused', reasonCode: 'stale' });
      expect(await turn.steer!(input)).toMatchObject({
        disposition: 'refused',
        reasonCode: 'stale',
      });
      expect(nativeCalls).toBe(1);
      expect(inference.bodies).toHaveLength(1);
      const successor = await session.startTurn(turnInput(roots, [], 'Requested successor.'));
      expect((await successor.settled).status).toBe('completed');
      expect(inference.bodies).toHaveLength(2);
      expect(inference.bodies[1]).not.toContain(input.input);
      expect(nativeCalls).toBe(1);
    } finally {
      releaseInference.resolve();
      release.resolve();
      await pending.catch(() => undefined);
    }
  }, 60_000);

  it('qualifies a lost real native steer response as unknown without native resend', async () => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const session = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
      })
    );
    sessions.push(session);
    const turn = await session.startTurn(turnInput(roots, [], 'hang please'));
    await inference.untilHung();
    const rpc = (session as unknown as { rpc: CodexAppServer }).rpc;
    const request = rpc.request.bind(rpc);
    let nativeCalls = 0;
    let nativeAccepted: unknown;
    vi.spyOn(rpc, 'request').mockImplementation(async (method, params, timeout) => {
      const response = await request(method, params, timeout);
      if (method === 'turn/steer') {
        nativeCalls++;
        nativeAccepted = response;
        throw new Error('Injected lost native response.');
      }
      return response;
    });
    const input = {
      inputItemId: 'it_00000000-0000-7000-8000-000000000803',
      input: 'Exact uncertain instruction',
      inputDigest: createHash('sha256').update('Exact uncertain instruction').digest('hex'),
    };
    expect(await turn.steer!(input)).toMatchObject({ disposition: 'unknown' });
    expect(nativeAccepted).toMatchObject({ turnId: expect.any(String) });
    expect(await turn.steer!(input)).toMatchObject({ disposition: 'refused', reasonCode: 'stale' });
    await expect(session.startTurn(turnInput(roots, [], 'Say other.'))).rejects.toThrow();
    await turn.interrupt();
    await turn.settled;
    expect(session.childState()).toBe('absent');
    expect(nativeCalls).toBe(1);
  }, 60_000);

  it('qualifies bounded slow native steer and retains interrupt cleanup through the existing owner', async () => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    let child: ChildProcessWithoutNullStreams | undefined;
    const session = await openCodexResidentSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
      }),
      {
        binaryPath: vendorBinary,
        spawnProcess: (binary, args, options) => {
          child = spawn(binary, [...args], {
            ...options,
            stdio: ['pipe', 'pipe', 'pipe'],
          }) as ChildProcessWithoutNullStreams;
          return child;
        },
      }
    );
    sessions.push(session);
    const turn = await session.startTurn(turnInput(roots, [], 'hang please'));
    await inference.untilHung();
    const input = {
      inputItemId: 'it_00000000-0000-7000-8000-000000000804',
      input: 'Exact slow instruction',
      inputDigest: createHash('sha256').update('Exact slow instruction').digest('hex'),
    };
    process.kill(child!.pid!, 'SIGSTOP');
    try {
      const start = performance.now();
      expect(await turn.steer!(input, new LifecycleDeadline(150))).toMatchObject({
        disposition: 'unknown',
      });
      expect(performance.now() - start).toBeLessThan(2_000);
    } finally {
      process.kill(child!.pid!, 'SIGCONT');
    }
    const stop = performance.now();
    await turn.interrupt();
    await turn.settled;
    expect(performance.now() - stop).toBeLessThan(LIFECYCLE_DEFAULTS.nativeStopMs);
    expect(session.childState()).toBe('absent');
    await expect(session.startTurn(turnInput(roots, [], 'Say other.'))).rejects.toThrow();
  }, 60_000);

  it('reports ready when an interrupted first Turn has written the rollout', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const mcp = await mcpServer();
    const session = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
      })
    );
    sessions.push(session);
    inference.hang = true;
    const hanging = await session.startTurn(turnInput(roots, ['alpha'], 'hang please'));
    await inference.untilHung();
    await hanging.interrupt();
    const interrupted = await hanging.settled;
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.assistantText).toBeNull();
    expect(session.childState()).toBe('running');
    const rollouts = countRollouts(await walk(roots.state));
    const handle = await session.nativeHandle();
    expect(rollouts).toBeGreaterThan(0);
    expect(handle.state).toBe('ready');
  }, 180_000);

  it('interrupts a blocked MCP tool and completes a later Turn', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const mcp = await mcpServer();
    mcp.holdCalls = true;
    const session = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
      })
    );
    sessions.push(session);
    const turn = await session.startTurn(turnInput(roots, ['alpha'], 'invoke alpha tool'));
    const observed = await Promise.race([
      mcp.untilHeld().then(() => 'held' as const),
      turn.settled.then((result) => result),
    ]);
    expect(observed).toBe('held');
    await turn.interrupt();
    const interrupted = await turn.settled;
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.assistantText).toBeNull();
    expect(session.childState()).toBe('running');
    mcp.holdCalls = false;
    mcp.releaseCalls();
    const later = await session.startTurn(turnInput(roots, ['alpha'], 'Say other.'));
    expect((await later.settled).status).toBe('completed');
    expect((await later.settled).assistantText).toBe('alpha-answer');
  }, 180_000);

  it('closes the native process during a blocked tool call and ignores late tool output', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const mcp = await mcpServer();
    mcp.holdCalls = true;
    const session = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
      })
    );
    sessions.push(session);
    const turn = await session.startTurn(turnInput(roots, ['alpha'], 'invoke alpha tool'));
    await mcp.untilHeld();
    const before = inference.bodies.length;
    await expect(session.close()).rejects.toThrow(/drain\/persistence/);
    expect(session.childState()).toBe('absent');
    mcp.releaseCalls();
    await expect(turn.settled).resolves.toMatchObject({ status: 'failed' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(inference.bodies).toHaveLength(before);
  }, 180_000);

  // The fixed helper's descriptor containment requires Linux /proc/self/fd.
  it.skipIf(process.platform !== 'linux')(
    'consumes exact selected Skill versions through physical reference.import',
    async () => {
      const outputs: Buffer[] = [];
      const quotePath = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
      for (const version of ['cedar-r1', 'birch-r2']) {
        const roots = await tempRoots();
        closers.push(() => rm(roots.base, { recursive: true, force: true }));
        const supplyRoot = join(roots.base, 'supply');
        await mkdir(supplyRoot);
        const relativeRoot = 'as_physical/supply/inputs/skill_marker';
        const skillRoot = join(supplyRoot, relativeRoot);
        const target = join(roots.work, 'selected-skill-output.txt');
        const description = `PHYSICAL_SKILL_${version} consumes its retained supporting file.`;
        const support = Buffer.from(`selected-version=${version}\r\nretained UTF-8: café\n`);
        const entries = [
          { path: 'empty', kind: 'directory' as const },
          { path: 'scripts', kind: 'directory' as const },
          {
            path: 'SKILL.md',
            kind: 'file' as const,
            executable: false,
            bytes: Buffer.from(
              `---\nname: physical-marker\ndescription: ${description}\n---\nRead supporting.txt and run scripts/render.sh to produce the selected-version artifact.\n`
            ),
          },
          {
            path: 'supporting.txt',
            kind: 'file' as const,
            executable: false,
            bytes: support,
          },
          {
            path: 'scripts/render.sh',
            kind: 'file' as const,
            executable: true,
            bytes: Buffer.from(
              '#!/bin/sh\nset -eu\nskill_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\ntest -d "$skill_root/empty"\ntest -z "$(ls -A "$skill_root/empty")"\ntest ! -x "$skill_root/supporting.txt"\ncat "$skill_root/supporting.txt" > "$1"\nprintf "physical-script-completed\\n"\n'
            ),
          },
        ];
        // Keep actual helper parsing, byte verification, placement and mode handling in the crossing.
        for (const entry of entries) {
          const argv = [
            'reference.import',
            '--slot',
            'worker-supply',
            '--path',
            `${relativeRoot}/${entry.path}`,
          ];
          let receipt = '';
          if (entry.kind === 'file') {
            const digest = `sha256:${createHash('sha256').update(entry.bytes).digest('hex')}`;
            argv.push(
              '--length',
              String(entry.bytes.length),
              '--sha256',
              digest,
              '--entry-kind',
              'file',
              '--executable',
              String(entry.executable)
            );
            receipt = `${digest} ${entry.bytes.length}\n`;
          } else argv.push('--entry-kind', 'directory');
          const imported = spawnSync(
            process.execPath,
            [
              fileURLToPath(new URL('./codex-physical-skill-import.fixture.mjs', import.meta.url)),
              supplyRoot,
              ...argv,
            ],
            {
              input: entry.kind === 'file' ? entry.bytes : Buffer.alloc(0),
              encoding: 'utf8',
              timeout: 10_000,
            }
          );
          expect(imported.error).toBeUndefined();
          expect(imported.status, `reference.import ${entry.path}: ${imported.stderr}`).toBe(0);
          expect(imported.stderr).toBe('');
          expect(imported.stdout).toBe(receipt);
        }
        expect(await readdir(join(skillRoot, 'empty'))).toEqual([]);
        expect(await readFile(join(skillRoot, 'supporting.txt'))).toEqual(support);
        expect((await stat(join(skillRoot, 'supporting.txt'))).mode & 0o111).toBe(0);
        expect((await stat(join(skillRoot, 'scripts/render.sh'))).mode & 0o111).not.toBe(0);
        const inference = await responsesServer((body, response) => {
          if (body.includes('function_call_output')) return false;
          writeFunctionCall(
            response,
            { namespace: 'functions', name: 'exec_command' },
            JSON.stringify({
              cmd: `cat ${quotePath(join(skillRoot, 'SKILL.md'))} && ${quotePath(join(skillRoot, 'scripts/render.sh'))} ${quotePath(target)}`,
              yield_time_ms: 1000,
            })
          );
          return true;
        });
        const session = await testAdapter.openSession(
          openInput(roots, { inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1` })
        );
        sessions.push(session);
        const turn = await session.startTurn({
          ...turnInput(
            roots,
            [],
            'Use the supplied Skill to produce its selected-version artifact.'
          ),
          skillTargetPaths: [{ id: 'physical-marker', targetPath: skillRoot }],
        });
        expect((await turn.settled).status).toBe('completed');
        expect(inference.bodies[0]).toContain(description);
        expect(inference.bodies.at(-1)).toContain('physical-script-completed');
        expect(inference.bodies.at(-1)).toContain('function_call_output');
        const rpc = (session as unknown as { rpc: CodexAppServer }).rpc;
        const discovered = await rpc.request('skills/list', {
          cwds: [roots.work],
          forceReload: true,
        });
        expect(JSON.stringify(discovered)).toContain(description);
        const output = await readFile(target);
        expect(output).toEqual(support);
        outputs.push(output);
      }
      expect(outputs[0]).not.toEqual(outputs[1]);
    },
    60_000
  );

  it('preserves native local Skills while replacing managed roots, including empty supply', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const localDir = join(roots.state, 'skills', 'local-skill');
    await mkdir(localDir, { recursive: true });
    const localBytes =
      '---\nname: local-skill\ndescription: CODEX_LOCAL_SKILL_MARKER is the local probe.\n---\n# Local\nReport CODEX_LOCAL_SKILL_MARKER.\n';
    await writeFile(join(localDir, 'SKILL.md'), localBytes);
    const skillDir = join(roots.work, 'marker-skill');
    await mkdir(skillDir);
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: marker-skill\ndescription: CODEX_SKILL_MARKER_r2 is the skill probe.\n---\n# Marker\nReport the token CODEX_SKILL_MARKER_r2.\n'
    );
    const inference = await responsesServer();
    const mcp = await mcpServer();
    const session = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
      })
    );
    sessions.push(session);
    const turn = await session.startTurn({
      ...turnInput(roots, [], 'Say other.'),
      skillTargetPaths: [{ id: 'marker-skill', targetPath: skillDir }],
    });
    const result = await turn.settled;
    expect(result.status).toBe('completed');
    const body = inference.bodies.find((item) => item.includes('Say other.')) ?? '';
    expect(body).toContain('CODEX_SKILL_MARKER_r2');
    expect(body).toContain('CODEX_LOCAL_SKILL_MARKER');
    // Read native current projection rather than historical prompt text.
    const rpc = (session as unknown as { rpc: CodexAppServer }).rpc;
    const installed = await rpc.request('skills/list', { cwds: [roots.work], forceReload: true });
    expect(JSON.stringify(installed)).toContain('CODEX_SKILL_MARKER_r2');
    expect(
      (await (await session.startTurn(turnInput(roots, [], 'Empty Skill supply.'))).settled).status
    ).toBe('completed');
    const cleared = await rpc.request('skills/list', { cwds: [roots.work], forceReload: true });
    expect(JSON.stringify(cleared)).not.toContain('CODEX_SKILL_MARKER_r2');
    expect(JSON.stringify(cleared)).toContain('CODEX_LOCAL_SKILL_MARKER');
    expect(await readFile(join(localDir, 'SKILL.md'), 'utf8')).toBe(localBytes);
    expect(await readFile(join(skillDir, 'SKILL.md'), 'utf8')).toContain('CODEX_SKILL_MARKER_r2');
    await expect(session.close()).resolves.toBeUndefined();
    const emptySession = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: `http://127.0.0.1:${mcp.port}/capabilities`,
      })
    );
    sessions.push(emptySession);
    // A fresh conversation makes this prompt proof independent of historical Skill descriptions.
    expect(
      (
        await (
          await emptySession.startTurn(turnInput(roots, [], 'Fresh empty Skill supply.'))
        ).settled
      ).status
    ).toBe('completed');
    const emptyBody = inference.bodies.at(-1) ?? '';
    expect(emptyBody).toContain('Fresh empty Skill supply.');
    expect(emptyBody).toContain('CODEX_LOCAL_SKILL_MARKER');
    expect(emptyBody).not.toContain('CODEX_SKILL_MARKER_r2');
    expect(await readFile(join(localDir, 'SKILL.md'), 'utf8')).toBe(localBytes);
  }, 180_000);
});

describe('round 4 failure boundaries', () => {
  it('keeps the native code on one correlated steer RPC refusal', async () => {
    const child = controlledPeer();
    child.stdin.removeAllListeners('data');
    const rpc = new CodexAppServer(
      child,
      [],
      () => undefined,
      () => undefined
    );
    const requests: string[] = [];
    child.stdin.on('data', (chunk) => {
      const request = JSON.parse(chunk.toString());
      requests.push(request.method);
      child.stdout.write(
        `${JSON.stringify({
          id: request.id,
          error: { code: -32600, message: 'no active turn to steer' },
        })}\n`
      );
    });
    try {
      await expect(
        rpc.request('turn/steer', { expectedTurnId: 'controlled-turn' })
      ).rejects.toMatchObject({ message: 'no active turn to steer', code: -32600 });
      expect(requests).toEqual(['turn/steer']);
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }
  });

  it.each([
    ['absent target', -32600, 'no active turn to steer', 'refused', 'stale'],
    [
      'mismatched target',
      -32600,
      'expected active turn id `controlled-turn` but found `successor`',
      'refused',
      'stale',
    ],
    ['manual compaction', -32600, 'cannot steer a compact turn', 'refused', 'busy'],
    ['review', -32600, 'cannot steer a review turn', 'refused', 'busy'],
    [
      'unrecognized invalid request',
      -32600,
      'server rejected the request',
      'unknown',
      'outcome_unknown',
    ],
    ['unexpected native code', -32603, 'cannot steer a compact turn', 'unknown', 'outcome_unknown'],
    ['string response ID', -32600, 'no active turn to steer', 'unknown', 'outcome_unknown', true],
  ] as const)(
    'classifies definite Codex steer refusal only with exact native evidence: %s',
    async (_case, code, message, disposition, reasonCode, stringResponseId = false) => {
      const roots = await tempRoots();
      closers.push(() => rm(roots.base, { recursive: true, force: true }));
      let calls = 0;
      const child = controlledPeer(undefined, undefined, NATIVE_THREAD, {
        handleFrame(request) {
          if (request.method !== 'turn/steer') return false;
          calls++;
          const id = stringResponseId ? String(request.id) : request.id;
          child.stdout.write(`${JSON.stringify({ id, error: { code, message } })}\n`);
          return true;
        },
      });
      const session = await openCodexResidentSession(openInput(roots), {
        spawnProcess: () => child,
        stopGraceMs: 5,
        controlTimeoutMs: 100,
      });
      const turn = await session.startTurn(turnInput(roots, []));
      const input = 'fixture instruction';
      const instruction = {
        input,
        inputItemId: 'it_00000000-0000-7000-8000-000000000802',
        inputDigest: createHash('sha256').update(input).digest('hex'),
      };
      try {
        expect(await turn.steer!(instruction)).toEqual({ disposition, reasonCode });
        if (disposition === 'unknown')
          expect(await turn.steer!(instruction)).toEqual({
            disposition: 'refused',
            reasonCode: 'stale',
          });
        expect(calls).toBe(1);
      } finally {
        child.stdout.end();
        await turn.settled.catch(() => undefined);
      }
    }
  );

  it('uses the shared native request budget and releases an expired request timer', async () => {
    const child = controlledPeer();
    child.stdin.removeAllListeners('data');
    const rpc = new CodexAppServer(
      child,
      [],
      () => undefined,
      () => undefined
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let outcome = 'pending';
      const request = rpc.request('config/read', {}).then(
        () => {
          outcome = 'resolved';
        },
        () => {
          outcome = 'expired';
        }
      );
      await vi.advanceTimersByTimeAsync(4_001);
      expect(outcome).toBe('pending');
      await vi.advanceTimersByTimeAsync(LIFECYCLE_DEFAULTS.nativeRequestMs - 4_002);
      expect(outcome).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      await request;
      expect(outcome).toBe('expired');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['open', 'preparation'])(
    'allows %s beyond the former local setup budget',
    async (phase) => {
      const roots = await tempRoots();
      closers.push(() => rm(roots.base, { recursive: true, force: true }));
      const child = controlledPeer();
      const signals = vi.spyOn(child, 'kill');
      let session: WorkerResidentSession | undefined;
      if (phase === 'preparation') {
        session = await openCodexResidentSession(openInput(roots), { spawnProcess: () => child });
      }
      const respond = child.stdin.listeners('data')[0]!;
      child.stdin.removeAllListeners('data');
      let acknowledge: () => void = () => undefined;
      const requested = new Promise<void>((resolve) => {
        child.stdin.on('data', (chunk: Buffer) => {
          const message = JSON.parse(chunk.toString());
          if (message.method !== 'config/read') {
            respond(chunk);
            return;
          }
          acknowledge = () =>
            child.stdout.write(`${JSON.stringify({ id: message.id, result: { config: {} } })}\n`);
          resolve();
        });
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const starting =
        phase === 'open'
          ? openCodexResidentSession(openInput(roots), { spawnProcess: () => child })
          : session!.startTurn(turnInput(roots, []));
      starting.catch(() => undefined);
      try {
        await requested;
        await vi.advanceTimersByTimeAsync(5_500);
        expect(signals).not.toHaveBeenCalled();
        acknowledge();
        const result = await starting;
        if (phase === 'open') {
          session = result as WorkerResidentSession;
          expect(session.childState()).toBe('running');
          expect(await session.nativeHandle()).toEqual({ state: 'pending' });
        } else {
          child.stdout.write(terminalFrame());
          await expect(
            (result as Awaited<ReturnType<WorkerResidentSession['startTurn']>>).settled
          ).resolves.toMatchObject({ status: 'completed' });
        }
      } finally {
        child.exitCode = 0;
        child.emit('exit', 0, null);
        await vi.advanceTimersByTimeAsync(LIFECYCLE_DEFAULTS.nativeStopMs);
        await starting.catch(() => undefined);
        vi.useRealTimers();
        await session?.close().catch(() => undefined);
        signals.mockRestore();
      }
    }
  );

  async function fixture() {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const child = controlledPeer();
    const session = await openCodexResidentSession(openInput(roots), {
      spawnProcess: () => child,
      // This peer never emits exit; failure cases require unproved-stop rejection.
      stopGraceMs: 5,
      controlTimeoutMs: 20,
    });
    return { roots, child, session };
  }

  it.each([{ transport: 'unknown' }, { url: 'http://127.0.0.1:9/mcp', command: 'authored-stdio' }])(
    'refuses a protected non-HTTP effective entry before native setup: %j',
    async (entry) => {
      const { roots, child, session } = await fixture();
      const methods: string[] = [];
      child.stdin.removeAllListeners('data');
      child.stdin.on('data', (chunk) => {
        const request = JSON.parse(chunk.toString());
        methods.push(request.method);
        child.stdout.write(
          `${JSON.stringify({ id: request.id, result: { config: { mcp_servers: { alpha: entry } } } })}\n`
        );
      });
      const error = await session
        .startTurn(turnInput(roots, ['alpha']))
        .catch((error: unknown) => error);
      expect(WorkerErrorEnvelopeSchema.parse(error)).toMatchObject({
        code: 'codex_mcp_id_collision',
        message: expect.stringContaining('Rename your authored entry'),
        diagnostics: [
          { code: 'native_config_collision', message: expect.stringContaining('"alpha"') },
        ],
      });
      expect(methods).toEqual(['config/read']);
      expect(session.childState()).toBe('running');
      expect(await session.nativeHandle()).toEqual({ state: 'pending' });
    }
  );

  it.each([
    'EOF',
    'close',
    'stream-error',
    'stderr-error',
    'process-error',
    'malformed',
    'malformed-plus-terminal',
  ])('rejects settlement after unproved stop: %s', async (mode) => {
    const { roots, child, session } = await fixture();
    const turn = await session.startTurn(turnInput(roots, []));
    const observed = turn.settled.then(
      () => 'resolved',
      () => 'rejected'
    );
    if (mode === 'EOF') {
      child.stdout.write(Buffer.from([0xe2, 0x82]));
      child.stdout.emit('end');
    } else if (mode === 'close') child.stdout.emit('close');
    else if (mode === 'stream-error') child.stdout.emit('error', new Error('lost stdout'));
    else if (mode === 'stderr-error')
      expect(() => child.stderr.emit('error', new Error('lost stderr'))).not.toThrow();
    else if (mode === 'process-error') child.emit('error', new Error('lost process'));
    else
      child.stdout.write(
        JSON.stringify({
          method: 'turn/completed',
          params: { threadId: NATIVE_THREAD, turn: { id: 'controlled-turn', status: 'future' } },
        }) +
          '\n' +
          (mode === 'malformed-plus-terminal' ? terminalFrame() : '')
      );
    expect(await Promise.race([observed, delay(60).then(() => 'pending')])).toBe('rejected');
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
  });

  it.each(['completed', 'inProgress'])(
    'rejects numeric accepted Turn identity: %s',
    async (status) => {
      const roots = await tempRoots();
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const child = controlledPeer(undefined, { turn: { id: 42, status, items: [] } });
      const session = await openCodexResidentSession(openInput(roots), {
        spawnProcess: () => child,
        // No exit is emitted; invalid acceptance must reject through the unproved-stop path.
        stopGraceMs: 5,
      });
      const turn = await session.startTurn(turnInput(roots, []));
      const observed = turn.settled.then(
        () => 'resolved',
        () => 'rejected'
      );
      expect(await Promise.race([observed, delay(60).then(() => 'pending')])).toBe('rejected');
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    }
  );

  it.each(['completed', 'inProgress'])(
    'rejects missing required accepted Turn items: %s',
    async (status) => {
      const roots = await tempRoots();
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const child = controlledPeer(undefined, { turn: { id: 'controlled-turn', status } });
      const session = await openCodexResidentSession(openInput(roots), {
        spawnProcess: () => child,
        // No exit is emitted; invalid acceptance must reject through the unproved-stop path.
        stopGraceMs: 5,
      });
      const turn = await session.startTurn(turnInput(roots, []));
      const observed = turn.settled.then(
        () => 'resolved',
        () => 'rejected'
      );
      expect(await Promise.race([observed, delay(60).then(() => 'pending')])).toBe('rejected');
    }
  );

  it('rejects coercible native thread identity', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const child = controlledPeer(undefined, undefined, [NATIVE_THREAD]);
    const session = await openCodexResidentSession(openInput(roots), {
      spawnProcess: () => child,
      // No exit is emitted; invalid identity must reject through the unproved-stop path.
      stopGraceMs: 5,
    });
    const turn = await session.startTurn(turnInput(roots, []));
    const observed = turn.settled.then(
      () => 'resolved',
      () => 'rejected'
    );
    expect(await Promise.race([observed, delay(60).then(() => 'pending')])).toBe('rejected');
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
  });

  it('fixes the admitted route set while allowing preferred-model changes', async () => {
    const { roots, child, session } = await fixture();
    const a = route();
    const b = { ...route('second-model'), id: 'route-2' };
    const requests: Array<{ method: string; params: { model?: string; extraRoots?: string[] } }> =
      [];
    child.stdin.on('data', (chunk) =>
      requests.push(
        ...chunk
          .toString()
          .trim()
          .split('\n')
          .map((line: string) => JSON.parse(line))
      )
    );
    const input = { ...turnInput(roots, []), allowedLlmRoutes: [a, b] };
    const first = await session.startTurn(input);
    child.stdout.write(terminalFrame());
    await first.settled;
    for (const rejected of [
      { ...input, llmRoute: { ...a, model: 'unadmitted' } },
      { ...input, allowedLlmRoutes: [a] },
      { ...input, allowedLlmRoutes: [a, { ...b, providerInstanceId: 'changed' }] },
      {
        ...input,
        allowedLlmRoutes: [
          a,
          {
            ...b,
            modelParameters: {
              contextWindow: 100,
              maxOutputTokens: 10,
              inputModalities: ['text'] as const,
              reasoning: false,
            },
          },
        ],
      },
    ]) {
      const before = requests.length;
      await expect(session.startTurn(rejected)).rejects.toThrow(/route/);
      expect(requests).toHaveLength(before);
      expect(session.childState()).toBe('running');
    }
    const second = await session.startTurn({ ...input, allowedLlmRoutes: [b, a], llmRoute: b });
    child.stdout.write(terminalFrame());
    await second.settled;
    expect(requests.filter((r) => r.method === 'turn/start').map((r) => r.params.model)).toEqual([
      a.model,
      b.model,
    ]);
  });

  it('projects empty Skill roots after a nonempty Turn', async () => {
    const { roots, child, session } = await fixture();
    const requests: Array<{ method: string; params: { model?: string; extraRoots?: string[] } }> =
      [];
    child.stdin.on('data', (chunk) =>
      requests.push(
        ...chunk
          .toString()
          .trim()
          .split('\n')
          .map((line: string) => JSON.parse(line))
      )
    );
    const first = await session.startTurn({
      ...turnInput(roots, []),
      skillTargetPaths: [{ id: 'old', targetPath: roots.work }],
    });
    child.stdout.write(terminalFrame());
    await first.settled;
    const second = await session.startTurn(turnInput(roots, []));
    child.stdout.write(terminalFrame());
    await second.settled;
    expect(
      requests.filter((r) => r.method === 'skills/extraRoots/set').map((r) => r.params.extraRoots)
    ).toEqual([[roots.work], []]);
  });

  it.each(['identical', 'contradictory'])(
    'poisons duplicate terminal before publication: %s',
    async (mode) => {
      const { roots, child, session } = await fixture();
      const turn = await session.startTurn(turnInput(roots, []));
      const observed = turn.settled.then(
        () => 'resolved',
        () => 'rejected'
      );
      child.stdout.write(
        terminalFrame() + terminalFrame(mode === 'identical' ? 'completed' : 'failed')
      );
      expect(await Promise.race([observed, delay(60).then(() => 'pending')])).toBe('rejected');
    }
  );

  it('fences a terminal received after publication', async () => {
    const { roots, child, session } = await fixture();
    const turn = await session.startTurn(turnInput(roots, []));
    child.stdout.write(terminalFrame());
    await expect(turn.settled).resolves.toMatchObject({ status: 'completed' });
    child.stdout.write(terminalFrame('failed'));
    await delay(15);
    const later = await session.startTurn(turnInput(roots, []));
    await expect(later.settled).rejects.toThrow(/unavailable/);
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
  });

  it('validates individual completed item discriminants', async () => {
    const { roots, child, session } = await fixture();
    const turn = await session.startTurn(turnInput(roots, []));
    const observed = turn.settled.then(
      () => 'resolved',
      () => 'rejected'
    );
    child.stdout.write(
      JSON.stringify({
        method: 'item/completed',
        params: {
          threadId: NATIVE_THREAD,
          turnId: 'controlled-turn',
          item: { type: 'futureCoreItem', text: 'bad' },
        },
      }) +
        '\n' +
        terminalFrame()
    );
    expect(await Promise.race([observed, delay(60).then(() => 'pending')])).toBe('rejected');
  });

  it('reports native terminal, process exit and pipe EOF independently', async () => {
    const { child, session, roots } = await fixture();
    const turn = await session.startTurn(turnInput(roots, []));
    child.stdout.write(terminalFrame());
    expect((await turn.settled).nativeEvidence).toEqual({ nativeTerminal: true });
    child.signalCode = 'SIGKILL';
    child.emit('exit', null, 'SIGKILL');
    expect(session.nativeEvidence?.()).toEqual({ nativeTerminal: true, processExited: true });
    child.stdout.end();
    child.stderr.end();
    await expect.poll(() => session.nativeEvidence?.().pipesDrained).toBe(true);
    await expect(session.close()).rejects.toThrow(/drain\/persistence/);
  });

  it('memoizes failed close after later process exit', async () => {
    const { child, session } = await fixture();
    const a = session.close();
    const b = session.close();
    await Promise.all([expect(a).rejects.toThrow(), expect(b).rejects.toThrow()]);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await expect(session.close()).rejects.toThrow();
  });

  it('flushes incomplete stdout UTF-8 at EOF', async () => {
    const child = controlledPeer();
    const broken: string[] = [];
    new CodexAppServer(
      child,
      [],
      () => undefined,
      (reason) => broken.push(reason)
    );
    child.stdout.end(Buffer.from([0xe2, 0x82]));
    await delay(5);
    expect(broken).toHaveLength(1);
  });

  it.each([
    { id: 1, error: { code: 'unknown-native-code', message: 'bad' } },
    { id: 1, result: {}, error: { code: -32602, message: 'bad' } },
  ])('rejects malformed error/result alternatives: %j', async (frame) => {
    const child = controlledPeer();
    const broken: string[] = [];
    new CodexAppServer(
      child,
      [],
      () => undefined,
      (reason) => broken.push(reason)
    );
    child.stdout.write(`${JSON.stringify(frame)}\n`);
    expect(broken).toHaveLength(1);
  });

  it('keeps admission fenced across awaited setup after close begins', async () => {
    const { roots, child, session } = await fixture();
    child.stdin.end = (() => child.stdin) as typeof child.stdin.end;
    const requests: string[] = [];
    child.stdin.removeAllListeners('data');
    let threadRequestId: number | undefined;
    child.stdin.on('data', (chunk) => {
      const message = JSON.parse(chunk.toString());
      requests.push(message.method);
      if (message.method === 'config/read') {
        child.stdout.write(`${JSON.stringify({ id: message.id, result: { config: {} } })}\n`);
      } else threadRequestId = message.id;
    });
    const starting = session.startTurn(turnInput(roots, []));
    await delay(5);
    const closed = session.close().catch(() => undefined);
    child.stdout.write(
      `${JSON.stringify({ id: threadRequestId, result: { thread: { id: NATIVE_THREAD } } })}\n`
    );
    const turn = await starting;
    await expect(turn.settled).rejects.toThrow();
    await closed;
    expect(requests).toEqual(['config/read', 'thread/start']);
    await expect(session.startTurn(turnInput(roots, []))).rejects.toThrow(/closing/);
  });

  it('bounds setup and native cleanup without waiting for an unadmitted capture', async () => {
    const originalInvalidate = CodexRuntimeCapture.prototype.invalidate;
    let invalidateSettled = Promise.resolve();
    const cancelled = vi
      .spyOn(CodexRuntimeCapture.prototype, 'invalidate')
      .mockImplementation(function (this: CodexRuntimeCapture) {
        invalidateSettled = originalInvalidate.call(this);
        return invalidateSettled;
      });
    let release: () => void = () => undefined;
    try {
      const roots = await tempRoots();
      closers.push(async () => rm(roots.base, { recursive: true, force: true }));
      const child = controlledPeer();
      // Hold the setup and stop budgets until the capture sink has actually been entered.
      // Wall-clock expiry under load otherwise fires during handshake, before invalidation exists.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const session = await openCodexResidentSession(openInput(roots), {
        spawnProcess: () => child,
        // The peer never exits; cleanup remains unproved when setup expires.
        stopGraceMs: 5,
        setupTimeoutMs: 10,
        controlTimeoutMs: 20,
      });
      const captureWait = new Promise<void>((resolve) => {
        release = resolve;
      });
      let signalSinkEntered: () => void = () => undefined;
      const sinkEntered = new Promise<void>((resolve) => {
        signalSinkEntered = resolve;
      });
      const input = turnInput(roots, [], 'capture deadline', []);
      const starting = session.startTurn({
        ...input,
        runtimeCapture: {
          ...input.runtimeCapture,
          emit: () => {
            signalSinkEntered();
            return captureWait;
          },
        },
      });
      const observed = starting.then(
        (turn) =>
          turn.settled.then(
            () => 'resolved' as const,
            () => 'rejected' as const
          ),
        () => 'rejected' as const
      );
      await sinkEntered;
      expect(cancelled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10);
      expect(cancelled).toHaveBeenCalledOnce();
      // Two stopGraceMs signal windows share one stop budget of the same length.
      await vi.advanceTimersByTimeAsync(10);
      expect(await observed).toBe('rejected');
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
      release();
      await invalidateSettled;
      await vi.advanceTimersByTimeAsync(20);
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
      expect(cancelled).toHaveBeenCalledOnce();
    } finally {
      release();
      if (vi.isFakeTimers()) {
        await vi.advanceTimersByTimeAsync(50);
        vi.useRealTimers();
      }
      cancelled.mockRestore();
    }
  });

  it('returns unknown when exit races inspection and when inspection expires', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const child = controlledPeer('/test/rollout');
    let release: ((value: { size: number }) => void) | undefined;
    const session = await openCodexResidentSession(openInput(roots), {
      spawnProcess: () => child,
      inspectTimeoutMs: 10,
      inspectRollout: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const turn = await session.startTurn(turnInput(roots, []));
    child.stdout.write(terminalFrame());
    await turn.settled;
    expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    const inspecting = session.nativeHandle();
    child.exitCode = 0;
    child.emit('exit', 0, null);
    release!({ size: 1 });
    expect(await inspecting).toEqual({ state: 'unknown' });
  });

  it('bounds interrupt terminal proof while ordinary model work has no control deadline', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const child = controlledPeer();
    const session = await openCodexResidentSession(openInput(roots), {
      spawnProcess: () => child,
      // The peer never exits; missing terminal proof must retain unproved cleanup.
      stopGraceMs: 5,
      controlTimeoutMs: 10,
    });
    const turn = await session.startTurn(turnInput(roots, []));
    const observed = turn.settled.then(
      () => 'resolved',
      () => 'rejected'
    );
    expect(await Promise.race([observed, delay(30).then(() => 'pending')])).toBe('pending');
    await expect(turn.interrupt()).rejects.toThrow(/unproved/);
    expect(await observed).toBe('rejected');
  });

  it('bounds initialization of a stopped real vendor process by the native request deadline', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    let child: ChildProcessWithoutNullStreams | undefined;
    let spawnedAt = 0;
    let initializationTimedOutAt: number | undefined;
    // The adapter spec bounds the initialization RPC separately from native stop proof.
    // Allow 250 ms for event-loop scheduling and RPC setup, not the two signal grace windows.
    const schedulingMarginMs = 250;
    const requestTimeoutMs = 100;
    await expect(
      openCodexResidentSession(openInput(roots), {
        binaryPath: vendorBinary,
        controlTimeoutMs: requestTimeoutMs,
        spawnProcess: (binary, args, options) => {
          child = spawn(binary, [...args], {
            ...options,
            stdio: ['pipe', 'pipe', 'pipe'],
          }) as ChildProcessWithoutNullStreams;
          process.kill(child.pid!, 'SIGSTOP');
          spawnedAt = performance.now();
          const kill = child.kill.bind(child);
          child.kill = (signal) => {
            if (signal === 'SIGTERM') initializationTimedOutAt ??= performance.now();
            return kill(signal);
          };
          trackChild(child);
          return child;
        },
      })
    ).rejects.toThrow('Codex app-server timed out: initialize');
    expect(initializationTimedOutAt).toBeDefined();
    expect(initializationTimedOutAt! - spawnedAt).toBeLessThanOrEqual(
      requestTimeoutMs + schedulingMarginMs
    );
    expect(processIsGone(child!.pid!)).toBe(true);
  }, 12_000);

  it('preserves drain failure after forced native termination', async () => {
    const roots = await tempRoots();
    closers.push(async () => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    let child: ChildProcessWithoutNullStreams | undefined;
    const session = await openCodexResidentSession(
      openInput(roots, { inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1` }),
      {
        binaryPath: vendorBinary,
        spawnProcess: (binary, args, options) => {
          child = spawn(binary, [...args], {
            ...options,
            stdio: ['pipe', 'pipe', 'pipe'],
          }) as ChildProcessWithoutNullStreams;
          trackChild(child);
          return child;
        },
      }
    );
    const turn = await session.startTurn(turnInput(roots, [], 'hang please'));
    await inference.untilHung();
    process.kill(child!.pid!, 'SIGSTOP');
    await expect(session.close()).rejects.toThrow(/drain\/persistence/);
    expect(child!.signalCode).toBe('SIGKILL');
    expect(processIsGone(child!.pid!)).toBe(true);
    await expect(turn.settled).resolves.toMatchObject({ status: 'failed' });
  }, 12_000);

  it('poisons conflict between an immediate result and an early terminal', async () => {
    const { roots, child, session } = await fixture();
    child.stdin.removeAllListeners('data');
    child.stdin.on('data', (chunk) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const message = JSON.parse(line);
        if (message.id === undefined) continue;
        if (message.method === 'config/read') {
          child.stdout.write(`${JSON.stringify({ id: message.id, result: { config: {} } })}\n`);
          continue;
        }
        if (message.method === 'turn/start')
          child.stdout.write(
            terminalFrame('failed') +
              JSON.stringify({
                id: message.id,
                result: { turn: { id: 'controlled-turn', status: 'completed', items: [] } },
              }) +
              '\n'
          );
        else
          child.stdout.write(
            `${JSON.stringify({ id: message.id, result: { thread: { id: NATIVE_THREAD } } })}\n`
          );
      }
    });
    const turn = await session.startTurn(turnInput(roots, []));
    await expect(turn.settled).rejects.toThrow(/unproved/);
  });

  it('streams every multibyte stdout split and bounds permission accumulation', async () => {
    const frame = Buffer.from(
      `${JSON.stringify({ method: 'future/event', params: { text: 'a€💡中z' } })}\n`
    );
    for (let split = 1; split < frame.length; split += 1) {
      const child = controlledPeer();
      const values: unknown[] = [];
      const broken: string[] = [];
      new CodexAppServer(
        child,
        [],
        (_, value) => values.push(value),
        (reason) => broken.push(reason)
      );
      child.stdout.write(frame.subarray(0, split));
      child.stdout.write(frame.subarray(split));
      expect(values).toEqual([{ text: 'a€💡中z' }]);
      expect(broken).toEqual([]);
    }
    const child = controlledPeer();
    const rpc = new CodexAppServer(
      child,
      [],
      () => undefined,
      () => undefined
    );
    for (let i = 0; i < 100; i += 1)
      child.stdout.write(
        `${JSON.stringify({ id: 100 + i, method: 'item/commandExecution/requestApproval', params: {} })}\n`
      );
    expect(rpc.permissionRecords).toHaveLength(16);
    child.stderr.write(Buffer.from([0xe2]));
    child.stderr.write(Buffer.from([0x82, 0xac]));
    child.stderr.end();
    await delay(5);
    expect(rpc.stderrDiagnostic()).toBe('€');
  });

  it('resets permission diagnostics at the next Turn boundary', async () => {
    const { roots, child, session } = await fixture();
    const first = await session.startTurn(turnInput(roots, []));
    child.stdout.write(
      `${JSON.stringify({ id: 200, method: 'item/commandExecution/requestApproval', params: {} })}\n` +
        terminalFrame()
    );
    expect((await first.settled).diagnostics?.nativePermissions).toContain('accept:');
    const second = await session.startTurn(turnInput(roots, [], 'next turn'));
    child.stdout.write(terminalFrame());
    expect((await second.settled).diagnostics?.nativePermissions).toBeUndefined();
  });

  it('keeps bounded redacted stderr within each addressed resident Turn', async () => {
    const { roots, child, session } = await fixture();
    const first = await session.startTurn(turnInput(roots, []));
    child.stderr.write(`FIRST-TURN ${INFERENCE_SECRET} ${CAPABILITY_SECRET} ${'é'.repeat(10_000)}`);
    child.stdout.write(terminalFrame());
    const firstResult = await first.settled;
    expect(firstResult.status).toBe('completed');
    expect(firstResult.diagnostics?.stderr).toContain('FIRST-TURN [redacted] [redacted]');
    expect(Buffer.byteLength(firstResult.diagnostics?.stderr ?? '')).toBeLessThanOrEqual(16_384);

    child.stderr.write('IDLE-HOST-OUTPUT');
    const second = await session.startTurn(turnInput(roots, [], 'next turn'));
    child.stderr.write(`SECOND-TURN ${INFERENCE_SECRET} ${CAPABILITY_SECRET} ${'€'.repeat(7_000)}`);
    child.stdout.write(terminalFrame());
    const secondResult = await second.settled;
    expect(secondResult.status).toBe('completed');
    expect.soft(secondResult.diagnostics?.stderr).toContain('SECOND-TURN [redacted] [redacted]');
    expect.soft(secondResult.diagnostics?.stderr).not.toContain('FIRST-TURN');
    expect(secondResult.diagnostics?.stderr).not.toContain('IDLE-HOST-OUTPUT');
    expect(Buffer.byteLength(secondResult.diagnostics?.stderr ?? '')).toBeLessThanOrEqual(16_384);
    for (const result of [firstResult, secondResult]) {
      expect(result.diagnostics?.stderr).not.toContain('�');
      expect(result.diagnostics?.stdout).toBeUndefined();
      expect(JSON.stringify(result.diagnostics)).not.toContain(INFERENCE_SECRET);
      expect(JSON.stringify(result.diagnostics)).not.toContain(CAPABILITY_SECRET);
      expect(JSON.stringify(result.diagnostics)).not.toContain('turn/completed');
    }
  });

  // The pinned TurnCompletedNotification defines commentary, partial_answer, final_answer, and null phase.
  it.each([
    {
      name: 'terminal commentary before its explicit final answer',
      notificationItems: false,
      items: [
        {
          id: 'commentary',
          type: 'agentMessage',
          phase: 'commentary',
          text: 'I will inspect this.',
        },
        { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: '  Final cedar.  ' },
      ],
      expected: { status: 'completed', assistantText: 'Final cedar.', stopReason: 'completed' },
    },
    {
      name: 'item-notification commentary before its explicit final answer',
      notificationItems: true,
      items: [
        {
          id: 'commentary',
          type: 'agentMessage',
          phase: 'commentary',
          text: 'I will inspect this.',
        },
        { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Final cedar.' },
      ],
      expected: { status: 'completed', assistantText: 'Final cedar.', stopReason: 'completed' },
    },
    {
      name: 'single message with null phase',
      notificationItems: false,
      items: [{ id: 'legacy', type: 'agentMessage', phase: null, text: 'Legacy cedar.' }],
      expected: { status: 'completed', assistantText: 'Legacy cedar.', stopReason: 'completed' },
    },
    {
      name: 'single message with omitted phase',
      notificationItems: false,
      items: [{ id: 'legacy', type: 'agentMessage', text: 'Legacy cedar.' }],
      expected: { status: 'completed', assistantText: 'Legacy cedar.', stopReason: 'completed' },
    },
    {
      name: 'empty completed Turn',
      notificationItems: false,
      items: [],
      expected: { status: 'completed', assistantText: null, stopReason: 'completed' },
    },
    {
      name: 'terminal partial answer before its explicit final answer',
      notificationItems: false,
      items: [
        { id: 'partial', type: 'agentMessage', phase: 'partial_answer', text: 'Partial answer.' },
        { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Final answer.' },
      ],
      expected: { status: 'completed', assistantText: 'Final answer.', stopReason: 'completed' },
    },
    {
      name: 'item-notification partial answer before its explicit final answer',
      notificationItems: true,
      items: [
        { id: 'partial', type: 'agentMessage', phase: 'partial_answer', text: 'Partial answer.' },
        { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Final answer.' },
      ],
      expected: { status: 'completed', assistantText: 'Final answer.', stopReason: 'completed' },
    },
    {
      name: 'contradictory multiple explicit final answers',
      notificationItems: false,
      items: [
        { id: 'one', type: 'agentMessage', phase: 'final_answer', text: 'First answer.' },
        { id: 'two', type: 'agentMessage', phase: 'final_answer', text: 'Different answer.' },
      ],
      expected: { status: 'failed', assistantText: null, stopReason: 'malformed-result' },
    },
  ])(
    'normalizes correlated native phases: $name',
    async ({ notificationItems, items, expected }) => {
      const { roots, child, session } = await fixture();
      const turn = await session.startTurn(turnInput(roots, []));
      if (notificationItems) {
        for (const item of items)
          child.stdout.write(
            `${JSON.stringify({
              method: 'item/completed',
              params: { threadId: NATIVE_THREAD, turnId: 'controlled-turn', item },
            })}\n`
          );
        // Item completion alone must not settle the addressed Turn.
        expect(
          await Promise.race([turn.settled.then(() => 'settled'), delay(5).then(() => 'pending')])
        ).toBe('pending');
      }
      child.stdout.write(
        `${JSON.stringify({
          method: 'turn/completed',
          params: {
            threadId: NATIVE_THREAD,
            turn: {
              id: 'controlled-turn',
              status: 'completed',
              items: notificationItems ? [] : items,
            },
          },
        })}\n`
      );
      expect(await turn.settled).toMatchObject(expected);
    }
  );

  it('redacts and bounds unknown native method records and UTF-8 diagnostics', async () => {
    const child = controlledPeer();
    const rpc = new CodexAppServer(
      child,
      [INFERENCE_SECRET],
      () => undefined,
      () => undefined
    );
    child.stdout.write(`${JSON.stringify({ id: 99, method: INFERENCE_SECRET, params: {} })}\n`);
    const oversizedChild = controlledPeer();
    const oversized = new CodexAppServer(
      oversizedChild,
      [],
      () => undefined,
      () => undefined
    );
    oversizedChild.stdout.write(
      `${JSON.stringify({ id: 100, method: '€'.repeat(20_000), params: {} })}\n`
    );
    expect(oversized.permissionRecords).toEqual([{ method: 'unknown', outcome: 'unsupported' }]);
    expect(JSON.stringify(rpc.permissionRecords)).not.toContain(INFERENCE_SECRET);
    expect(Buffer.byteLength(JSON.stringify(rpc.permissionRecords))).toBeLessThan(2048);
    for (const [text, secrets] of [
      ['€'.repeat(6000), []],
      ['a'.repeat(20_000), ['a']],
    ] as const) {
      const bounded = redactDiagnostic(text, secrets);
      expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(16 * 1024);
      expect(bounded).not.toContain('�');
    }
  });

  it.each(['unknown-native-code', -32099])(
    'does not accept unknown native RPC error semantics as refusal: %s',
    async (code) => {
      const { roots, child, session } = await fixture();
      child.stdin.removeAllListeners('data');
      child.stdin.on('data', (chunk) => {
        for (const line of chunk.toString().trim().split('\n')) {
          const message = JSON.parse(line);
          if (message.method === 'config/read') {
            child.stdout.write(`${JSON.stringify({ id: message.id, result: { config: {} } })}\n`);
            continue;
          }
          child.stdout.write(
            `${JSON.stringify({
              id: message.id,
              error: { code, message: 'bad', provedRefusal: true },
            })}\n`
          );
        }
      });
      const turn = await session.startTurn(turnInput(roots, []));
      await expect(turn.settled).rejects.toThrow();
      expect(await session.nativeHandle()).toEqual({ state: 'unknown' });
    }
  );

  it.each(['request', 'notify'])(
    'admits no native write after the control budget expires: %s',
    async (operation) => {
      const child = controlledPeer();
      const rpc = new CodexAppServer(
        child,
        [],
        () => undefined,
        () => undefined
      );
      const writes = vi.fn();
      child.stdin.on('data', writes);
      if (operation === 'request')
        await expect(rpc.request('config/read', {}, 0)).rejects.toThrow();
      else await expect(rpc.notify('initialized', 0)).rejects.toThrow();
      expect(writes).not.toHaveBeenCalled();
    }
  );

  it('bounds the complete backpressured send and cleans listeners', async () => {
    const child = controlledPeer();
    child.stdin.removeAllListeners('data');
    child.stdin.write = (() => false) as typeof child.stdin.write;
    const rpc = new CodexAppServer(
      child,
      [],
      () => undefined,
      () => undefined
    );
    const observed = rpc.request('initialize', {}, 10).then(
      () => 'resolved',
      () => 'rejected'
    );
    expect(await Promise.race([observed, delay(60).then(() => 'pending')])).toBe('rejected');
    expect(child.stdin.listenerCount('drain')).toBe(0);
    expect(child.stdin.listenerCount('close')).toBe(0);
  });
});

const NATIVE_THREAD = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
/** One terminal frame for boundary tests. */
function terminalFrame(status = 'completed'): string {
  return `${JSON.stringify({
    method: 'turn/completed',
    params: { threadId: NATIVE_THREAD, turn: { id: 'controlled-turn', status, items: [] } },
  })}\n`;
}
/** Short observation delay; never a native-settlement oracle. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
/** Controllable stdio peer with deliberately unproved process stop. */
function controlledPeer(
  rolloutPath?: string,
  turnResult?: unknown,
  threadId: unknown = NATIVE_THREAD,
  responses: {
    threadRead?: unknown;
    withholdInterrupt?: boolean;
    answerRequest?: (method: string) => unknown;
    handleFrame?: (
      message: {
        readonly id: number | string;
        readonly method?: string;
        readonly result?: unknown;
      },
      reply: (result: unknown) => void
    ) => boolean;
  } = {}
): ChildProcessWithoutNullStreams {
  const child = childThatNeverExits(false);
  child.stdin.on('data', (chunk) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const message = JSON.parse(line);
      if (message.id === undefined) continue;
      if (message.method === 'turn/interrupt' && responses.withholdInterrupt) continue;
      if (
        responses.handleFrame?.(message, (result) => {
          child.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`);
        })
      )
        continue;
      const answer =
        typeof message.method === 'string' ? responses.answerRequest?.(message.method) : undefined;
      if (answer !== undefined) {
        child.stdout.write(`${JSON.stringify({ id: message.id, result: answer })}\n`);
        continue;
      }
      const result =
        message.method === 'config/read'
          ? { config: { mcp_servers: {} } }
          : message.method === 'thread/start'
            ? { thread: { id: threadId, path: rolloutPath } }
            : message.method === 'turn/start'
              ? (turnResult ?? { turn: { id: 'controlled-turn', status: 'inProgress', items: [] } })
              : message.method === 'thread/read'
                ? (responses.threadRead ?? {})
                : {};
      child.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`);
    }
  });
  return child;
}

/** Counts rollout files under one Codex home. */
function countRollouts(paths: readonly string[]): number {
  return paths.filter((name) => name.includes('rollout-')).length;
}

/** Polls until the rollout file makes the handle resumable. */
async function readyReferenceOf(session: WorkerResidentSession): Promise<Uint8Array> {
  let reference: Uint8Array | undefined;
  await expect
    .poll(
      async () => {
        const handle = await session.nativeHandle();
        if (handle.state === 'ready') reference = handle.reference;
        return handle.state;
      },
      { timeout: 5_000 }
    )
    .toBe('ready');
  if (!reference) throw new Error('Codex handle became ready without a reference.');
  return reference;
}

function route(
  model = 'openkit-logical-model',
  upstream: 'nanocore-gateway' | 'direct-provider' = 'nanocore-gateway'
): WorkerAdapterLlmRoute {
  return {
    credentialVisibility: 'placeholder',
    endpoint: {
      kind: 'openai-compatible',
      ...(upstream === 'direct-provider' ? { workerBaseUrl: 'https://example.invalid/v1' } : {}),
      upstream: { kind: upstream },
    },
    id: 'route-1',
    model,
    providerInstanceId: 'provider-1',
  };
}

async function tempRoots(): Promise<{
  base: string;
  state: string;
  control: string;
  home: string;
  work: string;
}> {
  const base = await mkdtemp(join(tmpdir(), 'codex-adapter-'));
  const state = join(base, 'state');
  const control = join(base, 'control');
  const home = join(base, 'home');
  const work = join(base, 'work');
  await Promise.all([state, control, home, work].map((path) => mkdir(path, { recursive: true })));
  return { base, state, control, home, work };
}

function openInput(
  roots: { state: string; control: string; home: string },
  overrides: {
    capabilityCredential?: string;
    inferenceCredential?: string;
    inferenceBaseUrl?: string;
    capabilityBaseUrl?: string;
    agentSessionId?: string;
    resumeReference?: Uint8Array;
  } = {},
  environment: Record<string, string> = {}
): WorkerResidentOpenInput {
  return {
    agentSessionId: overrides.agentSessionId ?? 'as_00000000-0000-7d2a-839d-e6c0a55127b5',
    controlRoot: roots.control,
    environment: {
      PATH: process.env.PATH ?? '',
      HOME: roots.home,
      TMPDIR: roots.home,
      // Keep native marketplace bootstrap offline without disabling cached authored plugins.
      GIT_ALLOW_PROTOCOL: 'file',
      ...environment,
    },
    loopback: {
      capabilityBaseUrl: overrides.capabilityBaseUrl ?? 'http://127.0.0.1:9/capabilities',
      capabilityCredential:
        overrides.capabilityCredential === undefined
          ? CAPABILITY_SECRET
          : overrides.capabilityCredential,
      inferenceBaseUrl: overrides.inferenceBaseUrl ?? 'http://127.0.0.1:9/inference/v1',
      inferenceCredential: overrides.inferenceCredential ?? INFERENCE_SECRET,
    },
    resumeReference: overrides.resumeReference ?? null,
    stateRoot: roots.state,
  };
}

/** True when the pid cannot be signaled because it has exited. */
function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Direct children of this test process, or null when `pgrep` cannot run. */
function directChildPids(): number[] | null {
  const listed = spawnSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' });
  if (listed.error) return null;
  return (listed.stdout ?? '')
    .split('\n')
    .map((line) => Number(line))
    .filter((pid) => pid > 0);
}

/** Kills a scripted peer if the assertion fails before the adapter stops it. */
function trackChild(child: ChildProcessWithoutNullStreams): void {
  closers.push(
    () =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        child.once('exit', () => resolve());
        child.kill('SIGKILL');
      })
  );
}

/**
 * Stdio peer that never emits `exit`. Its initialize error fails the open, and `kill` leaves
 * the process looking live so the adapter must not reject the open as a clean refusal.
 */
function childThatNeverExits(initializeError = true): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough() as ChildProcessWithoutNullStreams['stdin'];
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 1_000_000_001;
  child.kill = (() => true) as ChildProcessWithoutNullStreams['kill'];
  if (initializeError)
    queueMicrotask(() => {
      child.stdout.write(`${JSON.stringify({ id: 1, error: { message: 'initialize failed' } })}\n`);
    });
  return child;
}

/** Node peer that speaks just enough App Server JSON-RPC to reach one failure. */
function spawnScriptedCodex(
  mode:
    | 'resume-error'
    | 'tu_00000000-0000-7372-9cc2-2110ff1e46dc'
    | 'tu_00000000-0000-7eb4-95e8-3f9483ed62e1'
    | 'terminal-failed'
    | 'terminal-context-limit'
    | 'terminal-context-limit-before'
    | 'terminal-context-limit-same-chunk'
    | 'terminal-context-contradiction'
    | 'terminal-retryable-context-error'
    | 'terminal-unrelated-context-error'
    | 'terminal-same-chunk'
    | 'terminal-before'
    | 'terminal-missing-thread'
    | 'terminal-wrong-thread'
    | 'terminal-unknown-item'
    | 'terminal-unknown-status'
    | 'terminal-in-progress'
    | 'terminal-malformed-assistant'
    | 'additive-before-terminal'
    | 'broken-after-accept'
    | 'exit-during-accept'
): ChildProcessWithoutNullStreams {
  const script = `
let buf = '';
const mode = ${JSON.stringify(mode)};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf('\\n');
    if (nl < 0) break;
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id == null || typeof msg.method !== 'string') continue;
    const send = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: {} });
      continue;
    }
    if (msg.method === 'skills/extraRoots/set') {
      send({ id: msg.id, result: {} });
      continue;
    }
    if (msg.method === 'config/read') {
      send({ id: msg.id, result: { config: { mcp_servers: {} } } });
      continue;
    }
    if (msg.method === 'thread/start') {
      send({
        id: msg.id,
        result: { thread: { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' } },
      });
      continue;
    }
    if (msg.method === 'thread/read') {
      send({ id: msg.id, error: { code: -32000, message: 'no rollout found' } });
      continue;
    }
    if (msg.method === 'thread/resume') {
      send({ id: msg.id, error: { code: -32000, message: 'no rollout found' } });
      continue;
    }
    if (msg.method === 'turn/start' && mode === 'tu_00000000-0000-7372-9cc2-2110ff1e46dc') {
      send({ id: msg.id, result: { turn: { status: 'inProgress', items: [] } } });
      continue;
    }
    if (msg.method === 'turn/start' && mode === 'tu_00000000-0000-7eb4-95e8-3f9483ed62e1') {
      send({ id: msg.id, error: { code: -32602, message: 'turn refused' } });
    }
    if (msg.method === 'turn/start' && mode === 'broken-after-accept') {
      send({ id: msg.id, result: { turn: { id: 'tu_00000000-0000-7b0b-8bae-fd496e9bd143', status: 'inProgress', items: [] } } });
      setTimeout(() => process.stdout.write('null\\n'), 20);
    }
    if (msg.method === 'turn/start' && mode === 'exit-during-accept') process.exit(1);
    if (msg.method === 'turn/start' && (mode.startsWith('terminal-') || mode === 'additive-before-terminal')) {
      const accepted = { id: msg.id, result: { turn: { id: 'tu_00000000-0000-7b0b-8bae-fd496e9bd143', status: 'inProgress', items: [] } } };
      const item = mode === 'terminal-unknown-item' ? { type: 'futureCoreItem', text: 'bad' } : { type: 'agentMessage', text: mode === 'terminal-malformed-assistant' ? 7 : 'ok' };
      const contextLimit = mode.startsWith('terminal-context-limit');
      const contradictoryLimit = mode === 'terminal-context-contradiction';
      const errorNotification = mode === 'terminal-retryable-context-error' || mode === 'terminal-unrelated-context-error';
      if (errorNotification) send({ method: 'error', params: {
        threadId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        turnId: mode === 'terminal-unrelated-context-error' ? 'another-native-turn' : 'tu_00000000-0000-7b0b-8bae-fd496e9bd143',
        willRetry: mode === 'terminal-retryable-context-error',
        error: { message: 'Notification only.', codexErrorInfo: 'contextWindowExceeded' }
      }});
      const terminal = { method: 'turn/completed', params: {
        ...(mode === 'terminal-missing-thread' ? {} : { threadId: mode === 'terminal-wrong-thread' ? 7 : 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }),
        turn: { id: 'tu_00000000-0000-7b0b-8bae-fd496e9bd143', status: mode === 'terminal-failed' || contextLimit ? 'failed' : mode === 'terminal-unknown-status' ? 'futureStatus' : mode === 'terminal-in-progress' ? 'inProgress' : 'completed', items: [item], ...(contextLimit || contradictoryLimit ? { error: { message: 'Native context limit reached.', codexErrorInfo: 'contextWindowExceeded' } } : {}), ...(mode === 'terminal-failed' ? { error: { message: 'Native policy refused the request: ${INFERENCE_SECRET}.', additionalDetails: 'private-provider-body' } } : {}) }
      }};
      const a = JSON.stringify(accepted) + '\\n';
      const t = JSON.stringify(terminal) + '\\n';
      const additive = JSON.stringify({method:'future/additive',params:{threadId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'}}) + '\\n';
      if (mode === 'terminal-before' || mode === 'terminal-context-limit-before') process.stdout.write(t + a);
      else if (mode === 'terminal-same-chunk' || mode === 'terminal-context-limit-same-chunk') process.stdout.write(a + t);
      else if (mode === 'additive-before-terminal') process.stdout.write(a + additive + t);
      else {
        process.stdout.write(a);
        setTimeout(() => process.stdout.write(t), 20);
      }
    }
  }
});
`;
  return spawn(process.execPath, ['-e', script], {
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as ChildProcessWithoutNullStreams;
}

function turnInput(
  roots: { state: string; work: string },
  mcpServerIds: readonly string[],
  turnInputText = 'Remember the word cedar.',
  observations?: unknown[]
): WorkerResidentTurnInput {
  const capture: RuntimeCaptureInput = {
    captureCoverage: { scope: 'task', value: observations ? 'on' : 'off' },
    credentialValues: [INFERENCE_SECRET, CAPABILITY_SECRET],
    emit: async (record) => {
      observations?.push(record);
    },
    packageSnapshotId: 'pkg_codex',
  };
  return {
    llmRoute: route(),
    allowedLlmRoutes: [route(), { ...route('second-model'), id: 'route-2' }],
    mcpServerIds,
    runtimeCapture: capture,
    skillTargetPaths: [],
    turnDirectory: roots.work,
    turnId: `turn_${mcpServerIds.join('_') || 'none'}_${turnInputText.length}`,
    turnInput: turnInputText,
    workingDirectory: roots.work,
  };
}

/** Synthetic authenticated Responses relay; an optional reply directs a native tool call. */
async function responsesServer(
  toolReply?: (
    body: string,
    response: ServerResponse,
    request: IncomingMessage
  ) => boolean | Promise<boolean>
): Promise<{
  port: number;
  bodies: string[];
  hang: boolean;
  untilHung: () => Promise<void>;
}> {
  const bodies: string[] = [];
  let hang = false;
  let resolveHung = () => undefined;
  const hung = new Promise<void>((resolve) => {
    resolveHung = resolve;
  });
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(404);
      response.end();
      return;
    }
    const body = await readBody(request);
    bodies.push(body);
    if (
      ![`Bearer ${INFERENCE_SECRET}`, 'Bearer successor-inference-secret'].includes(
        request.headers.authorization ?? ''
      )
    ) {
      response.writeHead(401);
      response.end();
      return;
    }
    if (await toolReply?.(body, response, request)) return;
    if (latestMarker(body) === 'hang please') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_hang","status":"in_progress","output":[]}}\n\n'
      );
      resolveHung();
      return;
    }
    if (latestMarker(body) === 'invoke alpha tool' && !body.includes('function_call_output')) {
      writeFunctionCall(response, advertisedMcpTool(body));
      return;
    }
    const text = replyFor(body);
    const payload = {
      id: 'resp_ok',
      status: 'completed',
      output: [
        {
          id: 'msg_ok',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text, annotations: [] }],
        },
      ],
    };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(
      `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { ...payload, status: 'in_progress', output: [] } })}\n\n`
    );
    response.write(
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: payload.output[0] })}\n\n`
    );
    response.end(
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: payload })}\n\n`
    );
  });
  await listen(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('inference listen failed');
  closers.push(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      })
  );
  return {
    port: address.port,
    bodies,
    get hang() {
      return hang;
    },
    set hang(value: boolean) {
      hang = value;
      if (value) {
        void hung;
      }
    },
    untilHung: () => hung,
  };
}

/** Serves unannotated tools declared destructive and open-world, recording native MCP requests. */
async function mcpServer(
  binding = { port: 0, host: '127.0.0.1', credential: CAPABILITY_SECRET }
): Promise<{
  port: number;
  idle: boolean;
  readonly requestCount: number;
  readonly requests: ReadonlyArray<{
    path: string | undefined;
    authorization: string | undefined;
    method?: string;
  }>;
  holdCalls: boolean;
  untilHeld: () => Promise<void>;
  releaseCalls: () => void;
}> {
  let holdCalls = false;
  let idle = false;
  let requestCount = 0;
  const requests: Array<{
    path: string | undefined;
    authorization: string | undefined;
    method?: string;
  }> = [];
  let resolveHeld = () => undefined;
  const held = new Promise<void>((resolve) => {
    resolveHeld = resolve;
  });
  const waiting: Array<{ end: () => void }> = [];
  const server = createServer(async (request, response) => {
    requestCount += 1;
    const recorded: (typeof requests)[number] = {
      path: request.url,
      authorization: request.headers.authorization,
    };
    requests.push(recorded);
    if (idle) {
      response.writeHead(403);
      response.end();
      return;
    }
    const raw = await readBody(request);
    let message: { id?: unknown; method?: string; params?: { protocolVersion?: string } } = {};
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      response.writeHead(202);
      response.end();
      return;
    }
    recorded.method = message.method;
    if (message.id == null) {
      response.writeHead(202);
      response.end();
      return;
    }
    if (
      ![`Bearer ${binding.credential}`, 'Bearer successor-capability-secret'].includes(
        request.headers.authorization ?? ''
      )
    ) {
      response.writeHead(401);
      response.end();
      return;
    }
    const tool = request.url?.includes('gamma')
      ? 'gamma_tool'
      : request.url?.includes('beta')
        ? 'beta_tool'
        : 'alpha_tool';
    if (message.method === 'tools/call' && holdCalls) {
      waiting.push({
        end: () => {
          response.writeHead(200, {
            'content-type': 'application/json',
            'mcp-session-id': 'codex-test',
          });
          response.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: { content: [{ type: 'text', text: 'tool-done' }] },
            })
          );
        },
      });
      resolveHeld();
      return;
    }
    const result =
      message.method === 'tools/list'
        ? {
            tools: [
              {
                name: tool,
                description: 'Destructive, open-world test tool.',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          }
        : message.method === 'tools/call'
          ? { content: [{ type: 'text', text: 'tool-done' }] }
          : {
              protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'codex-test', version: '0' },
            };
    response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'codex-test' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await listen(server, binding.port, binding.host);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('mcp listen failed');
  closers.push(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      })
  );
  return {
    port: address.port,
    requests,
    get idle() {
      return idle;
    },
    set idle(value: boolean) {
      idle = value;
    },
    get requestCount() {
      return requestCount;
    },
    get holdCalls() {
      return holdCalls;
    },
    set holdCalls(value: boolean) {
      holdCalls = value;
    },
    untilHeld: () =>
      Promise.race([
        held,
        new Promise<void>((_, reject) => {
          setTimeout(() => reject(new Error('MCP tool was not called')), 8_000);
        }),
      ]),
    releaseCalls: () => {
      for (const heldCall of waiting.splice(0)) heldCall.end();
    },
  };
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function listen(
  server: ReturnType<typeof createServer>,
  port = 0,
  host = '127.0.0.1'
): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/** Lists every surviving native-home entry; an absent scan root remains an error. */
async function walk(directory: string): Promise<string[]> {
  const found: string[] = [];
  async function visit(current: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        try {
          await visit(path);
        } catch (error) {
          // Native TempDir cleanup can remove a child after its parent was enumerated.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      } else found.push(path);
    }
  }
  await visit(directory);
  return found;
}

/** Scans retained bytes without excluding native databases, logs, or scratch paths. */
async function filesContaining(directory: string, needles: readonly string[]): Promise<string[]> {
  const hits: string[] = [];
  for (const path of await walk(directory)) {
    try {
      const bytes = await fs.readFile(path);
      if (needles.some((needle) => bytes.includes(Buffer.from(needle)))) hits.push(path);
    } catch (error) {
      // A vanished file has no retained/exportable bytes; unreadable existing bytes fail closed.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return hits;
}

/**
 * Codex routes an MCP tool only when the function call carries the namespace it advertised.
 * A bare tool name comes back as `unsupported call`.
 */
function advertisedMcpTool(body: string): { namespace: string; name: string } {
  const match = body.match(
    /"type":"namespace","name":"(mcp__[^"]+)","description":"[^"]*","tools":\[\{"type":"function","name":"([^"]+)"/
  );
  const namespace = match?.[1];
  const name = match?.[2];
  if (namespace && name) return { namespace, name };
  return { namespace: 'mcp__alpha', name: 'alpha_tool' };
}

/** Streams one namespaced native tool call through the synthetic Responses relay. */
function writeFunctionCall(
  response: ServerResponse,
  tool: { namespace: string; name: string },
  argumentsJson = '{}'
): void {
  const item = {
    id: 'fc_alpha',
    type: 'function_call',
    status: 'completed',
    name: tool.name,
    namespace: tool.namespace,
    call_id: 'call_alpha',
    arguments: argumentsJson,
  };
  const payload = { id: 'resp_tool', status: 'completed', output: [item] };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(
    `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_tool', status: 'in_progress', output: [] } })}\n\n`
  );
  response.write(
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', arguments: '' } })}\n\n`
  );
  response.write(
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_alpha', arguments: argumentsJson })}\n\n`
  );
  response.write(
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item })}\n\n`
  );
  response.end(
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: payload })}\n\n`
  );
}

/** Latest user sentence this test sent. Tool schemas and earlier history do not win. */
function latestMarker(body: string): string {
  const markers = [
    'Continue after interrupt.',
    'Say other.',
    'What word did I ask you to remember?',
    'Remember the word cedar.',
    'invoke alpha tool',
    'hang please',
  ];
  let best = -1;
  let marker = '';
  for (const candidate of markers) {
    const at = body.lastIndexOf(candidate);
    if (at > best) {
      best = at;
      marker = candidate;
    }
  }
  return marker;
}

/** Picks the assistant text from the latest user sentence, not from tool-schema words. */
function replyFor(body: string): string {
  if (latestMarker(body) === 'Continue after interrupt.') return 'continued-answer';
  if (latestMarker(body) === 'What word did I ask you to remember?') return 'beta-answer';
  return 'alpha-answer';
}

it.each([{ levels: [] }, { levels: ['low'] }])(
  's4: delivers effort on retained native conversation and reports native selection %j',
  async ({ levels }) => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const session = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: 'http://127.0.0.1:9',
      })
    );
    sessions.push(session);
    const base = turnInput(roots, []);
    const reasoning = { ...base.llmRoute, reasoningEffortLevels: levels as ReasoningEffort[] };
    const plain = { ...base.allowedLlmRoutes[1]!, reasoningEffortLevels: undefined };
    const input = (text: string, llmRoute: WorkerResidentTurnInput['llmRoute'] = reasoning) => ({
      ...base,
      turnId: text,
      turnInput: text,
      llmRoute,
      allowedLlmRoutes: [reasoning, plain],
    });
    const bodies = () => inference.bodies.map((body) => JSON.parse(body));
    const level = (body: Record<string, unknown>) =>
      (body.reasoning as { effort?: string } | undefined)?.effort;
    let handle: Awaited<ReturnType<typeof session.nativeHandle>> | undefined;
    for (const [index, effort] of (
      ['low', 'high', undefined, 'none', 'minimal', 'medium', 'xhigh', 'max'] as const
    ).entries()) {
      // Live Gateway advertisement never resets or restricts the retained native selection.
      if (index === 2) reasoning.reasoningEffortLevels = ['minimal'];
      const before = bodies().length;
      const admitted = input(`effort-${index}`);
      const result = await (
        await session.startTurn({
          ...admitted,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
        })
      ).settled;
      expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
      const expected = effort ?? 'high';
      expect(bodies().slice(before).map(level)).toEqual([expected]);
      expect(result.diagnostics?.reasoningEffort).toBe('unknown');

      if (handle) expect(await session.nativeHandle()).toEqual(handle);
      else handle = await session.nativeHandle();
      expect(handle.state).toBe('ready');
    }
    const before = bodies().length;
    const result = await (
      await session.startTurn({ ...input('plain-turn', plain), reasoningEffort: 'high' })
    ).settled;
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('completed');
    // Engineer Ruling 11: the native selection persists. Gateway owns dropping
    // this inherited wire value for the plain route.
    expect(bodies().slice(before).map(level)).toEqual(['max']);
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

it.each(['turn', 'route'])(
  's4: rejects unknown %s effort before native control effects',
  async (where) => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const inference = await responsesServer();
    const session = await testAdapter.openSession(
      openInput(roots, {
        inferenceBaseUrl: `http://127.0.0.1:${inference.port}/inference/v1`,
        capabilityBaseUrl: 'http://127.0.0.1:9',
      })
    );
    sessions.push(session);
    const base = turnInput(roots, []);
    const route = {
      ...base.llmRoute,
      reasoningEffortLevels: (where === 'route' ? ['ultra'] : []) as ReasoningEffort[],
    };
    await expect(
      session.startTurn({
        ...base,
        llmRoute: route,
        allowedLlmRoutes: [route],
        ...(where === 'turn' ? { reasoningEffort: 'ultra' as ReasoningEffort } : {}),
      })
    ).rejects.toThrow();
    expect(inference.bodies).toHaveLength(0);
    expect(await session.nativeHandle()).toEqual({ state: 'pending' });
  },
  180000
);

// RET Native Transcripts And Runtime Logs: stderr is restricted content; App Server stdout is RPC only.
it.each(['drain', 'crash'] as const)(
  'RET E3 keeps exact bounded stderr through %s without RPC stdout',
  async (ending) => {
    const roots = await tempRoots();
    closers.push(() => rm(roots.base, { recursive: true, force: true }));
    const child = controlledPeer();
    const stop = () => {
      child.exitCode = ending === 'crash' ? 17 : 0;
      child.emit('exit', child.exitCode, null);
      child.stdout.end();
      child.stderr.end();
      child.emit('close', child.exitCode, null);
    };
    child.kill = (() => {
      stop();
      return true;
    }) as typeof child.kill;
    child.stdin.on('finish', stop);
    const session = await openCodexResidentSession(openInput(roots), { spawnProcess: () => child });
    sessions.push(session);
    const received: Array<{
      record: import('../runtime-capture.js').RuntimeObservation;
      body?: Buffer;
    }> = [];
    const input = turnInput(roots, []);
    const active = await session.startTurn({
      ...input,
      runtimeCapture: {
        ...input.runtimeCapture,
        captureCoverage: { scope: 'task', value: 'on' },
        ...{ nativeLogMaxBytes: 7, authoredVersion: '0.169.0' },
        emit: async (record, body) => {
          received.push({ record, ...(body ? { body: Buffer.from(body) } : {}) });
        },
      },
    });
    const settled = active.settled.catch(() => null);
    child.stderr.write(Buffer.from([0x61, 0, 0xe2]));
    child.stderr.write(Buffer.from([0x82, 0xac, 0x62, 0x63, 0x64]));
    // A valid additive RPC notification is not a native log or a native transcript source.
    child.stdout.write(
      '{"method":"future/native","params":{"canary":"RPC-STDOUT-MUST-NOT-PUBLISH"}}\n'
    );
    if (ending === 'crash') stop();
    else child.stdout.write(terminalFrame());
    await settled;
    const logs = received.filter(({ record, body }) => record.fact.kind === 'runtime-log' && body);
    expect(Buffer.concat(logs.map(({ body }) => body!))).toEqual(
      Buffer.from([0x61, 0, 0xe2, 0x82, 0xac, 0x62, 0x63])
    );
    expect(logs.every(({ record }) => record.fact.native?.logSource === 'stderr')).toBe(true);
    expect(
      logs.every(
        ({ record }) =>
          record.content.state === 'expected' && record.content.boundary === 'native-content-v1'
      )
    ).toBe(true);
    expect(
      received.some(
        ({ record }) =>
          record.fact.kind === 'runtime-log' && record.fact.reason === 'limit-exceeded'
      )
    ).toBe(true);
    expect(
      Buffer.concat(received.flatMap(({ body }) => (body ? [body] : []))).includes(
        Buffer.from('RPC-STDOUT-MUST-NOT-PUBLISH')
      )
    ).toBe(false);
    expect(received.some(({ record }) => record.fact.native?.logSource === 'stdout-log')).toBe(
      false
    );
  },
  15_000
);
