import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerResidentSession, WorkerResidentTurnInput } from '../adapter-registry.js';
import type { SupervisedProcess } from '../process-supervisor.js';
import { startSyntheticInference } from '../test-support/inference.js';
import { deepseekResidentAdapter } from './deepseek.js';

const INDEPENDENT_SESSION_UPDATE_LIMIT_BYTES = 16 * 1024 * 1024;

// Defaults are image supply; test runs never import the developer's native home.
let imageHome: string;
beforeEach(() => {
  imageHome = mkdtempSync(join(tmpdir(), 'deepseek-test-image-'));
  vi.stubEnv('HOME', imageHome);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(imageHome, { force: true, recursive: true });
});
/** Runs the actual adapter in an isolated supervisor; unhandled errors are fatal. */
function probe(scenario: string): Promise<{ code: number | null; output: string }> {
  const script = `
    import { registerHooks } from 'node:module';
    import { readFileSync, existsSync } from 'node:fs';
    import ts from 'typescript6';
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier.endsWith('.js') && specifier.startsWith('.') && context.parentURL) {
          const candidate = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
          if (existsSync(candidate)) return { url: candidate.href, shortCircuit: true };
        }
        return next(specifier, context);
      },
      load(url, context, next) {
        if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true,
          source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 } }).outputText };
        return next(url, context);
      }
    });
    await import(${JSON.stringify(new URL('./deepseek-fault-probe.ts', import.meta.url).href)});
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--unhandled-rejections=strict', '--input-type=module', '--eval', script, scenario],
      { cwd: fileURLToPath(new URL('../../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let output = '';
    child.stdout.on('data', (bytes) => {
      output += bytes;
    });
    child.stderr.on('data', (bytes) => {
      output += bytes;
    });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, output }));
  });
}

describe('DeepSeek subprocess failure boundaries', () => {
  it.each([
    'write',
    'read',
    'premature-close',
    'transport',
    'write-unproved',
    'idle-read',
    'idle-write',
    'method',
    'request-result',
    'request-error',
    'response-params',
    'response-noid',
    'both',
    'error',
    'id',
    'missing',
    'params',
    'typed-id',
    'additive',
    'close',
    'close-unproved',
    'content',
    'content-unproved',
    'overflow',
    'overflow-unproved',
  ])(
    'stops or fences %s without escaping the supervisor',
    async (scenario) => {
      const result = await probe(scenario);
      expect(result.output).not.toMatch(/Unhandled|unhandled rejection/i);
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain(`PROBE-PASS ${scenario}`);
    },
    40_000
  );

  it('enforces the 16 MiB session update ceiling on the active session with output_limit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'deepseek-fault-limit-'));
    for (const name of ['state', 'control', 'work']) mkdirSync(join(root, name));
    const inference = await startSyntheticInference(() => ({ hang: true }));
    let session: WorkerResidentSession | undefined;
    try {
      session = await deepseekResidentAdapter.openSession({
        launchId: 'fault-limit',
        controlRoot: join(root, 'control'),
        stateRoot: join(root, 'state'),
        environment: { PATH: process.env.PATH ?? '', TMPDIR: tmpdir() },
        resumeReference: null,
        loopback: {
          inferenceBaseUrl: inference.url,
          inferenceCredential: 'synthetic-inference-credential',
          capabilityBaseUrl: 'http://127.0.0.1:9',
          capabilityCredential: 'synthetic-capability-credential',
        },
      });
      const route: WorkerResidentTurnInput['llmRoute'] = {
        credentialVisibility: 'none',
        endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
        id: 'route',
        model: 'probe-model',
        providerInstanceId: 'provider',
      };
      const active = await session.startTurn({
        llmRoute: route,
        allowedLlmRoutes: [route],
        mcpServerIds: [],
        skillTargetPaths: [],
        workingDirectory: join(root, 'work'),
        turnDirectory: join(root, 'work'),
        turnId: 'turn-limit',
        turnInput: 'hang',
        runtimeCapture: {
          captureCoverage: { scope: 'workspace', value: 'off' },
          credentialValues: [],
          emit: async () => undefined,
          packageSnapshotId: 'snapshot',
        },
      });
      await vi.waitFor(() => expect(inference.requests.length).toBeGreaterThan(0));
      const handle = await session.nativeHandle();
      if (handle.state !== 'ready') throw new Error('expected ready handle');
      const sessionId = new TextDecoder().decode(handle.reference);
      const internals = session as unknown as { host: SupervisedProcess };
      const emptyParams = {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
        },
      };
      const overheadBytes = Buffer.byteLength(JSON.stringify(emptyParams), 'utf8');
      const params = {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'x'.repeat(INDEPENDENT_SESSION_UPDATE_LIMIT_BYTES - overheadBytes + 1),
          },
        },
      };
      expect(Buffer.byteLength(JSON.stringify(params), 'utf8')).toBe(
        INDEPENDENT_SESSION_UPDATE_LIMIT_BYTES + 1
      );
      const frame = JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params,
      });
      internals.host.stdout.emit('data', Buffer.from(`${frame}\n`));
      const result = await active.settled;
      expect(result).toMatchObject({
        assistantText: null,
        status: 'failed',
        stopReason: 'output_limit',
      });
    } finally {
      await session?.close().catch(() => undefined);
      await inference.close();
      rmSync(root, { force: true, recursive: true });
    }
  }, 40_000);

  it.each([
    ['non-numeric code only', { code: 'bad', message: 'valid error text' }],
    ['non-string message only', { code: -32600, message: 7 }],
  ] as const)(
    'rejects a malformed native error envelope with %s before SDK forwarding',
    async (_label, errorObject) => {
      const root = mkdtempSync(join(tmpdir(), 'deepseek-fault-err-'));
      for (const name of ['state', 'control', 'work']) mkdirSync(join(root, name));
      const inference = await startSyntheticInference(() => ({ hang: true }));
      let session: WorkerResidentSession | undefined;
      try {
        session = await deepseekResidentAdapter.openSession({
          launchId: 'fault-err',
          controlRoot: join(root, 'control'),
          stateRoot: join(root, 'state'),
          environment: { PATH: process.env.PATH ?? '', TMPDIR: tmpdir() },
          resumeReference: null,
          loopback: {
            inferenceBaseUrl: inference.url,
            inferenceCredential: 'synthetic-inference-credential',
            capabilityBaseUrl: 'http://127.0.0.1:9',
            capabilityCredential: 'synthetic-capability-credential',
          },
        });
        const route: WorkerResidentTurnInput['llmRoute'] = {
          credentialVisibility: 'none',
          endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
          id: 'route',
          model: 'probe-model',
          providerInstanceId: 'provider',
        };
        const active = await session.startTurn({
          llmRoute: route,
          allowedLlmRoutes: [route],
          mcpServerIds: [],
          skillTargetPaths: [],
          workingDirectory: join(root, 'work'),
          turnDirectory: join(root, 'work'),
          turnId: 'turn-err',
          turnInput: 'hang',
          runtimeCapture: {
            captureCoverage: { scope: 'workspace', value: 'off' },
            credentialValues: [],
            emit: async () => undefined,
            packageSnapshotId: 'snapshot',
          },
        });
        await vi.waitFor(() => expect(inference.requests.length).toBeGreaterThan(0));
        const internals = session as unknown as {
          host: SupervisedProcess;
          outbound: PassThrough;
          promptRequestId: number;
        };
        const frame = JSON.stringify({
          jsonrpc: '2.0',
          id: internals.promptRequestId,
          error: errorObject,
        });
        let forwarded = false;
        internals.outbound.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes(frame)) forwarded = true;
        });
        internals.host.stdout.emit('data', Buffer.from(`${frame}\n`));
        const result = await active.settled;
        expect(result.status).toBe('failed');
        expect(forwarded).toBe(false);
        expect(session.childState()).toBe('absent');
      } finally {
        await session?.close().catch(() => undefined);
        await inference.close();
        rmSync(root, { force: true, recursive: true });
      }
    },
    40_000
  );
});
