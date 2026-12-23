import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import {
  WORKER_ADAPTERS,
  type WorkerResidentTurn,
  type WorkerResidentTurnInput,
} from '../adapter-registry.js';
import type { SandboxIntegrationClient } from '../integration-client.js';
import { runResidentTurn } from '../turn.js';

export const lineage = {
  launchId: 'launch_00000000-0000-7903-b6e3-9c24a9a663ee',
  packageSnapshotId: 'pkg_provenance',
  threadId: 'th_00000000-0000-71c6-9c44-9f6b3fa169f2',
  turnId: 'tu_00000000-0000-757c-9567-a7db75693c37',
  workspaceId: 'ws_00000000-0000-78cf-93c8-cdd8251ab364',
};

/** Runs the real pre-launch parser and terminal publisher against an inert resident. */
export function residentTurnFixture(
  provenance: unknown,
  adapterId = 'codex',
  turnInput = 'Inspect the admitted capture.'
) {
  const root = mkdtempSync(join(tmpdir(), 'worker-turn-provenance-'));
  const packagePath = join(root, 'package.json');
  writeFileSync(
    packagePath,
    JSON.stringify({
      control: {
        adapter: { kind: 'openkit-worker-shim', targetRuntime: adapterId },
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
        transcript: { runtimeProvenance: provenance },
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
      observability: { captureCoverage: { scope: 'server', value: 'off' } },
      runtime: { command: { argv: ['openkit-worker-shim'], workingDirectory: root } },
      extensions: { openkit: { turnInput } },
      scope: { ...lineage, requestId: 'request_provenance' },
    })
  );
  const startTurn = vi.fn(
    async (_input: WorkerResidentTurnInput): Promise<WorkerResidentTurn> => ({
      interrupt: async () => undefined,
      settled: Promise.resolve({
        assistantText: null,
        status: 'completed' as const,
        stopReason: 'completed',
      }),
    })
  );
  const sessionDir = join(root, 'capture');
  type Observe = Parameters<SandboxIntegrationClient['bindTurnRouteTokens']>[4];
  let observe: Observe;
  return {
    root,
    sessionDir,
    startTurn,
    /** An inference request of the active native work, as the Integration passes it on. */
    infer: async (...request: Parameters<NonNullable<Observe>>) => observe?.(...request),
    run: (
      options: Pick<
        Partial<Parameters<typeof runResidentTurn>[0]>,
        'leaseId' | 'onStarted' | 'onInputAccepted' | 'fetch'
      > = {}
    ) =>
      runResidentTurn({
        adapterId,
        createInputConsumptionObserver: WORKER_ADAPTERS[adapterId]?.createInputConsumptionObserver,
        lineage,
        packagePath,
        sessionDir,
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
          bindTurnRouteTokens(
            ...bound: Parameters<SandboxIntegrationClient['bindTurnRouteTokens']>
          ) {
            observe = bound[4];
          },
          clearTurnRouteTokens() {},
          async drainTurn() {
            return 0;
          },
        } as unknown as SandboxIntegrationClient,
        fetch: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
        }),
        ...options,
        resident: {
          startTurn,
          exited: new Promise<void>(() => undefined),
          childState: () => 'running',
          close: async () => undefined,
          nativeHandle: async () => ({ state: 'pending' }),
        },
      }),
  };
}
