// Contract: docs/core/runtime-model.md and docs/core/observability.md: worker Turn closeout
// reconciles authenticated worker-inference gateway calls with runtime provenance streams
// before canonical completion and quarantines broken captures without publishing assistant items.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CapabilityUsageResponseSchema,
  ListThreadItemsResponseSchema,
  ListWorkspaceAuditEventsResponseSchema,
  ListWorkspaceEvidenceBundlesResponseSchema,
  ListWorkspaceRuntimeEvidenceResponseSchema,
} from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { workspaceIdForOwner } from '@openkit/protocol';
import {
  type WorkerLineage,
  type WorkerRuntimeNativeOriginIndexEntry,
  WorkerRuntimeNativeOriginIndexEntrySchema,
  type WorkerRuntimeRawStreamManifest,
  WorkerRuntimeRawStreamManifestSchema,
} from '@openkit/worker-protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../app.js';
import { listWorkspaceEvidenceBundles } from '../evidence-bundles.js';
import type {
  LLMGatewayDispatchContext,
  LLMGatewayProviderDispatcher,
} from '../llm/provider-dispatcher.js';
import { ProviderRegistry } from '../providers/registry.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import {
  createAdmittedModeledWorkerExecutor,
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  openTestWorkspaceDb,
  startWithExecutorAttempt,
  turnRuntimeLineage,
  turnRuntimeSha256,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { listWorkspaceRuntimeEvidence } from './runtime-evidence.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import {
  createWorkerRuntimeOriginRef,
  type ImportWorkerRuntimeProvenanceInput,
  importWorkerRuntimeProvenance,
} from './worker-runtime-provenance.js';
import type { WorkerTranscriptPayload } from './worker-transcript.js';

const TURN_ROOT_NATIVE_ID = '019f1000-0000-7000-8000-000000000001';
const TURN_CHILD_NATIVE_ID = '019f1000-0000-7000-8000-000000000002';
const TURN_CHILD_B_NATIVE_ID = '019f1000-0000-7000-8000-000000000003';
const TURN_NATIVE_SESSION_ID = '019f1000-0000-7000-8000-000000000010';
const TURN_CHILD_RAW_MESSAGE = 'private child raw answer must not become a canonical item';

interface TurnRuntimeNativeFrame {
  record: Record<string, unknown>;
  origin: Partial<
    Pick<
      WorkerRuntimeNativeOriginIndexEntry,
      | 'nativeSessionId'
      | 'nativeThreadId'
      | 'parentNativeThreadId'
      | 'nativeTurnId'
      | 'runtimeRole'
      | 'runtimeNickname'
      | 'runtimeDepth'
    >
  >;
}

interface TurnRuntimeStream {
  bytes: Buffer;
  entries: WorkerRuntimeNativeOriginIndexEntry[];
  manifest: WorkerRuntimeRawStreamManifest['streams'][number];
}

interface TurnRuntimeProvenanceCapture {
  collection: NonNullable<WorkerTranscriptPayload['runtimeProvenance']>;
  nativeOriginIndexPath: string;
  rawStreamsRoot: string;
  rawStreamPaths: Record<string, string>;
  streamManifestPath: string;
}

function createTurnRuntimeStream(
  lineage: WorkerLineage,
  streamRef: string,
  sourceKind: 'primary' | 'runtime-thread',
  frames: TurnRuntimeNativeFrame[]
): TurnRuntimeStream {
  const chunks: Buffer[] = [];
  const entries: WorkerRuntimeNativeOriginIndexEntry[] = [];
  let byteOffset = 0;
  for (const [frameSequence, frame] of frames.entries()) {
    const bytes = Buffer.from(`${JSON.stringify(frame.record)}\n`);
    chunks.push(bytes);
    entries.push(
      WorkerRuntimeNativeOriginIndexEntrySchema.parse({
        adapterVersion: '0.153.4',
        byteLength: bytes.byteLength,
        byteOffset,
        eventKind: frame.record.type,
        frameSequence,
        frameSha256: turnRuntimeSha256(bytes),
        lineage,
        ...frame.origin,
        parseStatus: 'parsed',
        runtimeFamily: 'codex',
        schemaVersion: 1,
        streamRef,
      })
    );
    byteOffset += bytes.byteLength;
  }
  const bytes = Buffer.concat(chunks);
  return {
    bytes,
    entries,
    manifest: {
      bytes: bytes.byteLength,
      captureStatus: 'complete',
      frameCount: frames.length,
      sha256: turnRuntimeSha256(bytes),
      sourceKind,
      stableTerminal: true,
      streamRef,
    },
  };
}

function turnRuntimeSessionMeta(
  threadId: string,
  parentThreadId?: string
): Record<string, unknown> {
  return {
    payload: {
      cwd: '/private/runtime-provenance',
      id: threadId,
      originator: 'codex_exec',
      ...(parentThreadId ? { parent_thread_id: parentThreadId } : {}),
      session_id: TURN_NATIVE_SESSION_ID,
      source: parentThreadId
        ? {
            subagent: {
              thread_spawn: {
                agent_nickname: 'Curie',
                agent_role: 'researcher',
                depth: 1,
                parent_thread_id: parentThreadId,
              },
            },
          }
        : 'exec',
      timestamp: '2026-07-13T00:00:00.000Z',
    },
    timestamp: '2026-07-13T00:00:00.000Z',
    type: 'session_meta',
  };
}

function createTurnRuntimeProvenanceCapture(
  root: string,
  environmentPackage: AgentEnvironmentPackage,
  failure: 'missing' | 'tampered' | 'unmapped' | 'withheld-transcript' | null = null,
  streamLayout: 'per-stream' | 'shared-root' = 'shared-root'
): TurnRuntimeProvenanceCapture {
  const lineage = turnRuntimeLineage(environmentPackage);
  const rawStreamsRoot = join(root, 'runtime', 'raw');
  const streamManifestPath = join(root, 'runtime', 'raw-streams.json');
  const nativeOriginIndexPath = join(root, 'runtime', 'native-origin-index.jsonl');
  const streams = [
    createTurnRuntimeStream(lineage, 'stream-0000.jsonl', 'primary', [
      {
        record: { thread_id: TURN_ROOT_NATIVE_ID, type: 'thread.started' },
        origin: { nativeThreadId: TURN_ROOT_NATIVE_ID },
      },
      {
        record: {
          item: {
            receiver_thread_ids: [TURN_CHILD_NATIVE_ID, TURN_CHILD_B_NATIVE_ID],
            sender_thread_id: TURN_ROOT_NATIVE_ID,
            status: 'completed',
            tool: 'spawn_agent',
            type: 'collab_tool_call',
          },
          type: 'item.completed',
        },
        origin: { nativeThreadId: TURN_ROOT_NATIVE_ID },
      },
    ]),
    createTurnRuntimeStream(lineage, 'stream-0001.jsonl', 'runtime-thread', [
      {
        record: turnRuntimeSessionMeta(TURN_ROOT_NATIVE_ID),
        origin: {
          nativeSessionId: TURN_NATIVE_SESSION_ID,
          nativeThreadId: TURN_ROOT_NATIVE_ID,
        },
      },
    ]),
    createTurnRuntimeStream(lineage, 'stream-0002.jsonl', 'runtime-thread', [
      {
        record: turnRuntimeSessionMeta(TURN_CHILD_NATIVE_ID, TURN_ROOT_NATIVE_ID),
        origin: {
          nativeSessionId: TURN_NATIVE_SESSION_ID,
          nativeThreadId: TURN_CHILD_NATIVE_ID,
          parentNativeThreadId: TURN_ROOT_NATIVE_ID,
          runtimeDepth: 1,
          runtimeNickname: 'Curie',
          runtimeRole: 'researcher',
        },
      },
      {
        record: {
          payload: {
            content: [{ text: TURN_CHILD_RAW_MESSAGE, type: 'output_text' }],
            role: 'assistant',
            type: 'message',
          },
          timestamp: '2026-07-13T00:00:01.000Z',
          type: 'response_item',
        },
        origin: {
          nativeSessionId: TURN_NATIVE_SESSION_ID,
          nativeThreadId: TURN_CHILD_NATIVE_ID,
          parentNativeThreadId: TURN_ROOT_NATIVE_ID,
          runtimeDepth: 1,
          runtimeNickname: 'Curie',
          runtimeRole: 'researcher',
        },
      },
    ]),
    createTurnRuntimeStream(lineage, 'stream-0003.jsonl', 'runtime-thread', [
      {
        record: turnRuntimeSessionMeta(TURN_CHILD_B_NATIVE_ID, TURN_ROOT_NATIVE_ID),
        origin: {
          nativeSessionId: TURN_NATIVE_SESSION_ID,
          nativeThreadId: TURN_CHILD_B_NATIVE_ID,
          parentNativeThreadId: TURN_ROOT_NATIVE_ID,
          runtimeDepth: 1,
          runtimeNickname: 'Curie',
          runtimeRole: 'researcher',
        },
      },
    ]),
  ];
  const manifest = WorkerRuntimeRawStreamManifestSchema.parse({
    adapterVersion: '0.153.4',
    captureStatus: 'complete',
    lineage,
    primaryStreamRef: 'stream-0000.jsonl',
    runtimeFamily: 'codex',
    schemaVersion: 1,
    streams: streams.map((stream, index) =>
      failure === 'tampered' && index === 2
        ? { ...stream.manifest, sha256: `sha256:${'f'.repeat(64)}` }
        : stream.manifest
    ),
  });
  const rawStreamPaths = Object.fromEntries(
    streams.map((stream, index) => [
      stream.manifest.streamRef,
      streamLayout === 'per-stream'
        ? join(
            root,
            'runtime',
            `staged-${String(index).padStart(4, '0')}`,
            stream.manifest.streamRef
          )
        : join(rawStreamsRoot, stream.manifest.streamRef),
    ])
  );
  for (const stream of streams) {
    const streamPath = rawStreamPaths[stream.manifest.streamRef];
    if (!streamPath) {
      throw new Error(`Missing runtime provenance fixture path for ${stream.manifest.streamRef}.`);
    }
    mkdirSync(dirname(streamPath), { recursive: true });
    writeFileSync(streamPath, stream.bytes);
  }
  writeFileSync(
    nativeOriginIndexPath,
    `${streams
      .flatMap((stream) => stream.entries)
      .map((entry) => JSON.stringify(entry))
      .join('\n')}\n`
  );

  if (failure !== 'missing') {
    writeFileSync(streamManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  // The native owner still declares this stream, but the backend withholds its bytes.
  if (failure === 'withheld-transcript') {
    rmSync(rawStreamPaths['stream-0000.jsonl']!);
  }

  return {
    collection: {
      diagnostics:
        failure && failure !== 'unmapped'
          ? [
              {
                code: `worker_runtime_provenance_${failure}`,
                message: `Runtime provenance collection is ${failure}.`,
                path: streamManifestPath,
              },
            ]
          : [],
      manifestPath: streamManifestPath,
      missingPaths: failure === 'missing' ? [streamManifestPath] : [],
      nativeOriginIndexPath,
      rawStreamPaths:
        failure === 'unmapped'
          ? Object.fromEntries(
              Object.entries(rawStreamPaths).filter(
                ([streamRef]) => streamRef !== 'stream-0002.jsonl'
              )
            )
          : rawStreamPaths,
    },
    nativeOriginIndexPath,
    rawStreamsRoot,
    rawStreamPaths,
    streamManifestPath,
  };
}

describe('worker Turn runtime provenance reconciliation and quarantine', () => {
  it('reconciles worker inference with runtime provenance before one canonical outer result', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-provenance-success-'));
    const captureRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-provenance-capture-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(captureRoot, { recursive: true, force: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Import governed runtime provenance'
    );
    const backend = new FakeWorkerGovernanceBackend({
      capabilities: [
        'container',
        'transcript-sink',
        'worker-control',
        'trusted-worker-inference-relay',
        'worker.runtime-provenance.v1',
      ],
    });
    let capture: TurnRuntimeProvenanceCapture | null = null;
    backend.runtimeProvenanceFactory = (environmentPackage) => {
      capture = createTurnRuntimeProvenanceCapture(
        captureRoot,
        environmentPackage,
        null,
        'per-stream'
      );
      return capture.collection;
    };
    const sandboxBindingRef = 'lease-binding:provenance-blackbox-1';
    const workerControlToken = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const workerInferenceToken = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
    const workerCapabilityToken = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
    const workerControlGateway = new WorkerControlGateway({
      resolveTokenBinding: () => ({ status: 'accepted' }),
    });
    const workerRequests: Array<{ prompt_cache_key?: string }> = [];
    const llmGatewayDispatcher = {
      createResponses: vi.fn(
        async (
          _provider: unknown,
          request: { model: string; prompt_cache_key?: string },
          context: LLMGatewayDispatchContext
        ) => {
          const source = context.transport?.rawOutput;
          const settle = source?.sourceStarted();
          try {
            source?.sourceEvent();
            workerRequests.push(request);
            context.onUsage?.({ input_tokens: 3, output_tokens: 1, total_tokens: 4 });
            return {
              id: 'resp_provenance_blackbox',
              model: request.model,
              object: 'response' as const,
              output: [],
              status: 'completed' as const,
            };
          } finally {
            settle?.();
          }
        }
      ),
    } as unknown as LLMGatewayProviderDispatcher;
    const app = createApp({
      coreDb,
      gatewayConfig: createTestGatewayConfig(),
      llmGatewayDispatcher,
      mode: 'local',
      providerCredentialResolver: (secretRef) =>
        secretRef === 'test:provenance-api-key' ? 'synthetic-provenance-api-key' : null,
      providerRegistry: new ProviderRegistry([
        {
          defaultModel: 'openai/gpt-5.2',
          displayName: 'Agent OpenRouter',
          id: 'agent-openrouter',
          kind: 'llm-gateway',
          models: ['openai/gpt-5.2'],
          secretRef: 'test:provenance-api-key',
          vendor: 'openrouter',
        },
      ]),
      store,
      workerControlGateway,
    });
    const materialize = backend.materialize.bind(backend);
    vi.spyOn(backend, 'materialize').mockImplementation(async (environmentPackage, context) => {
      workerControlGateway.registerSession(environmentPackage, {
        sandboxBindingRef,
        workerCapabilityToken,
        workerControlToken,
        workerInferenceToken,
      });
      return materialize(environmentPackage, context);
    });

    async function postWorkerInference(
      nativeThreadId: string,
      nativeCacheLineageId: string,
      parentNativeThreadId?: string,
      options: { body?: Record<string, unknown>; expectedStatus?: number } = {}
    ): Promise<Response> {
      const response = await app.request('/api/worker-inference/v1/responses', {
        body: JSON.stringify({
          input: 'Deterministic worker inference',
          model: 'openai/gpt-5.2',
          openkit_runtime_hint: {
            runtimeFamily: 'codex',
            nativeSessionId: TURN_NATIVE_SESSION_ID,
            nativeThreadId,
            nativeCacheLineageId,
            ...(parentNativeThreadId ? { parentNativeThreadId, subagentKind: 'thread_spawn' } : {}),
          },
          ...options.body,
        }),
        headers: {
          authorization: `Bearer ${workerInferenceToken}`,
          'content-type': 'application/json',
        },
        method: 'POST',
      });

      expect(response.status, await response.clone().text()).toBe(options.expectedStatus ?? 200);
      return response;
    }

    const collectTranscript = backend.collectTranscript.bind(backend);
    vi.spyOn(backend, 'collectTranscript').mockImplementation(async () => {
      await postWorkerInference(TURN_ROOT_NATIVE_ID, 'cache_shared');
      await postWorkerInference(TURN_CHILD_NATIVE_ID, 'cache_child_a', TURN_ROOT_NATIVE_ID);
      await postWorkerInference(TURN_CHILD_B_NATIVE_ID, 'cache_shared', TURN_ROOT_NATIVE_ID);
      const bypassResponse = await postWorkerInference(
        TURN_ROOT_NATIVE_ID,
        'cache_shared',
        undefined,
        { body: { provider_id: 'public-default' }, expectedStatus: 403 }
      );
      await expect(bypassResponse.json()).resolves.toMatchObject({
        error: { code: 'worker_inference_lineage_mismatch' },
      });
      expect(workerRequests).toHaveLength(3);
      return collectTranscript();
    });
    let importedCapture: unknown = null;
    const runtimeProvenanceImporter = vi.fn(async (input: ImportWorkerRuntimeProvenanceInput) => {
      backend.calls.push('importRuntimeProvenance');
      expect(
        store
          .listThreadItems(DEFAULT_WORKER_WORKSPACE_ID, DEFAULT_WORKER_THREAD_ID)
          .filter((item) => item.turnId === turn.id && item.type === 'assistant-message')
      ).toEqual([]);
      expect(capture).not.toBeNull();
      importedCapture = input.capture;
      return importWorkerRuntimeProvenance(input);
    });
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_governance_provenance_success_1'),
        environmentBackend: { kind: 'openshell' },
        now: () => '2026-07-13T00:00:01.000Z',
        runtimeProvenanceImporter,
      },
      true
    );

    await startWithExecutorAttempt(
      coreDb,
      executor,
      store,
      turn,
      testEntityId('launch', 'as_governance_provenance_success_1'),
      '2026-07-13T00:00:00.000Z',
      'Import governed runtime provenance',
      {
        agentSetup: createTestAgentSetup({
          provider: {
            model: 'openai/gpt-5.2',
            origin: 'server-providers',
            providerId: 'agent-openrouter',
            secretRef: null,
          },
          requiredCapabilities: ['trusted-worker-inference-relay', 'worker.runtime-provenance.v1'],
        }),
        requestId: '00000000-0000-4000-8000-000000000220',
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      }
    );

    expect(runtimeProvenanceImporter).toHaveBeenCalledOnce();
    expect(importedCapture).toEqual({
      nativeOriginIndexPath: capture?.nativeOriginIndexPath,
      rawStreamPaths: capture?.rawStreamPaths,
      streamManifestPath: capture?.streamManifestPath,
    });
    expect(backend.calls.indexOf('importRuntimeProvenance')).toBeGreaterThan(
      backend.calls.indexOf('collectTranscript')
    );
    expect(backend.calls.indexOf('importRuntimeProvenance')).toBeLessThan(
      backend.calls.indexOf('collectWorkspaceChanges')
    );
    const evidenceResponse = await app.request(
      ...operationRequest('evidence.bundle-list', { workspaceId: DEFAULT_WORKER_WORKSPACE_ID }, {})
    );
    expect(evidenceResponse.status, await evidenceResponse.clone().text()).toBe(200);
    const evidence = ListWorkspaceEvidenceBundlesResponseSchema.parse(
      await evidenceResponse.json()
    );
    const rawBundle = evidence.evidenceBundles.find(
      (bundle) => bundle.sourceKind === 'worker-runtime-provenance-raw'
    );
    const indexBundle = evidence.evidenceBundles.find(
      (bundle) => bundle.sourceKind === 'worker-runtime-provenance-index'
    );
    expect(
      evidence.evidenceBundles.filter(
        (bundle) => bundle.sourceKind === 'worker-runtime-provenance-raw'
      )
    ).toHaveLength(1);
    expect(
      evidence.evidenceBundles.filter(
        (bundle) => bundle.sourceKind === 'worker-runtime-provenance-index'
      )
    ).toHaveLength(1);
    expect(rawBundle).toMatchObject({
      importStatus: 'promoted',
      rawEvidenceRefs: [],
      retentionClass: 'restricted-raw',
    });
    expect(indexBundle).toMatchObject({
      importStatus: 'promoted',
      retentionClass: 'turn-evidence',
    });
    expect(indexBundle?.summary).toContain('4 streams');
    expect(indexBundle?.summary).toContain('2 children');
    expect(indexBundle?.summary).toContain('3/3 gateway calls reconciled');
    const upstreamCacheKeys = workerRequests.map((request) => request.prompt_cache_key);
    expect(upstreamCacheKeys).toEqual([
      expect.stringMatching(/^openkit:responses:[a-f0-9]{32}$/),
      expect.stringMatching(/^openkit:responses:[a-f0-9]{32}$/),
      expect.stringMatching(/^openkit:responses:[a-f0-9]{32}$/),
    ]);
    expect(upstreamCacheKeys[0]).toBe(upstreamCacheKeys[2]);
    expect(upstreamCacheKeys[1]).not.toBe(upstreamCacheKeys[2]);
    expect(JSON.stringify(workerRequests)).not.toContain('cache_shared');
    expect(JSON.stringify(workerRequests)).not.toContain('cache_child_a');

    const usageResponse = await app.request(
      ...operationRequest('usage.read', { workspaceId: DEFAULT_WORKER_WORKSPACE_ID }, {})
    );
    expect(usageResponse.status, await usageResponse.clone().text()).toBe(200);
    const usage = CapabilityUsageResponseSchema.parse(await usageResponse.json());
    const workerCalls = usage.capabilityCalls.filter(
      (call) => call.serviceRef === 'worker-inference-gateway'
    );
    const packageSnapshotId = backend.lastPackage!.snapshotId;
    const rootOriginRef = createWorkerRuntimeOriginRef(packageSnapshotId, TURN_ROOT_NATIVE_ID);
    const childOriginRef = createWorkerRuntimeOriginRef(packageSnapshotId, TURN_CHILD_NATIVE_ID);
    const childBOriginRef = createWorkerRuntimeOriginRef(packageSnapshotId, TURN_CHILD_B_NATIVE_ID);
    const callsByOrigin = new Map(workerCalls.map((call) => [call.runtimeOriginRef, call]));
    const workerCallIds = new Set(workerCalls.map((call) => call.id));
    expect(workerCalls).toHaveLength(3);
    expect(new Set(workerCalls.map((call) => call.packageSnapshotId))).toEqual(
      new Set([packageSnapshotId])
    );
    expect(new Set(workerCalls.map((call) => call.requestId))).toHaveProperty('size', 3);
    expect(new Set(workerCalls.map((call) => call.runtimeOriginRef))).toEqual(
      new Set([rootOriginRef, childOriginRef, childBOriginRef])
    );
    expect(callsByOrigin.get(rootOriginRef)?.runtimeCacheLineageRef).toBe(
      callsByOrigin.get(childBOriginRef)?.runtimeCacheLineageRef
    );
    expect(callsByOrigin.get(childOriginRef)?.runtimeCacheLineageRef).not.toBe(
      callsByOrigin.get(childBOriginRef)?.runtimeCacheLineageRef
    );
    expect(
      new Set(
        usage.usageRecords
          .filter((record) => workerCallIds.has(record.capabilityCallId))
          .map((record) => record.capabilityCallId)
      )
    ).toEqual(workerCallIds);

    const auditResponse = await app.request(
      ...operationRequest('audit.workspace-list', { workspaceId: DEFAULT_WORKER_WORKSPACE_ID }, {})
    );
    expect(auditResponse.status, await auditResponse.clone().text()).toBe(200);
    const audit = ListWorkspaceAuditEventsResponseSchema.parse(await auditResponse.json());
    const linkedFinishEvents = audit.auditEvents.filter(
      (event) =>
        event.action === 'capability.finish' &&
        event.capabilityCallId !== null &&
        workerCallIds.has(event.capabilityCallId)
    );
    expect(new Set(linkedFinishEvents.map((event) => event.capabilityCallId))).toEqual(
      workerCallIds
    );
    expect(linkedFinishEvents.every((event) => event.outcome === 'succeeded')).toBe(true);

    const runtimeEvidenceResponse = await app.request(
      ...operationRequest('evidence.runtime-list', { workspaceId: DEFAULT_WORKER_WORKSPACE_ID }, {})
    );
    expect(runtimeEvidenceResponse.status, await runtimeEvidenceResponse.clone().text()).toBe(200);
    const runtimeEvidence = ListWorkspaceRuntimeEvidenceResponseSchema.parse(
      await runtimeEvidenceResponse.json()
    ).runtimeEvidence.filter((record) => record.phase === 'transcript-collection');
    expect(runtimeEvidence).toEqual([
      expect.objectContaining({
        outcome: 'succeeded',
        phase: 'transcript-collection',
      }),
    ]);
    expect(runtimeEvidence[0]?.evidenceBundleIds).toHaveLength(2);
    const itemsResponse = await app.request('/api/app/operations/thread.items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
        threadId: DEFAULT_WORKER_THREAD_ID,
      }),
    });
    expect(itemsResponse.status, await itemsResponse.clone().text()).toBe(200);
    const turnItems = ListThreadItemsResponseSchema.parse(await itemsResponse.json()).items.filter(
      (item) => item.turnId === turn.id
    );
    expect(turnItems.filter((item) => item.type === 'assistant-message')).toEqual([
      expect.objectContaining({
        text: 'Governed worker completed the task.',
        type: 'assistant-message',
      }),
    ]);
    expect(JSON.stringify(turnItems)).not.toContain(TURN_CHILD_RAW_MESSAGE);
    expect(store.getTurnById(turn.id)).toMatchObject({ status: 'completed' });
  });

  it.each(['missing', 'tampered', 'unmapped', 'withheld-transcript'] as const)(
    'fails the outer turn while retaining %s runtime provenance quarantine evidence',
    async (failure) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-governance-provenance-${failure}-`));
      const captureRoot = mkdtempSync(
        join(tmpdir(), `openkit-governance-provenance-${failure}-capture-`)
      );
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
        rmSync(captureRoot, { recursive: true, force: true });
      });

      const store = await createDemoStore({ dataRoot });
      if (failure === 'withheld-transcript') {
        store.setLiveCaptureCoverage({ scope: 'server', value: 'on' });
      }
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      });
      const turn = await createAssignedTurn(
        store,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        `Reject ${failure} runtime provenance`
      );
      const backend = new FakeWorkerGovernanceBackend({
        capabilities: [
          'container',
          'transcript-sink',
          'worker-control',
          'trusted-worker-inference-relay',
          'worker.runtime-provenance.v1',
        ],
      });
      backend.runtimeProvenanceFactory = (environmentPackage) =>
        createTurnRuntimeProvenanceCapture(captureRoot, environmentPackage, failure).collection;
      const runtimeProvenanceImporter = vi.fn(async (input: ImportWorkerRuntimeProvenanceInput) => {
        backend.calls.push('importRuntimeProvenance');
        return importWorkerRuntimeProvenance(input);
      });
      const executor = await createAdmittedModeledWorkerExecutor({
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', `as_governance_provenance_${failure}_1`),
        environmentBackend: { kind: 'openshell' },
        now: () => '2026-07-13T00:00:01.000Z',
        runtimeProvenanceImporter,
      });

      await expect(
        startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', `as_governance_provenance_${failure}_1`),
          '2026-07-13T00:00:00.000Z',
          `Reject ${failure} runtime provenance`,
          {
            agentSetup: createTestAgentSetup({
              provider: {
                model: 'openai/gpt-5.2',
                origin: 'server-providers',
                providerId: 'agent-openrouter',
                secretRef: null,
              },
              requiredCapabilities: [
                'trusted-worker-inference-relay',
                'worker.runtime-provenance.v1',
              ],
            }),
            requestId: `00000000-0000-4000-8000-${failure === 'missing' ? '000000000221' : failure === 'tampered' ? '000000000222' : '000000000223'}`,
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        )
      ).rejects.toThrow();

      expect(runtimeProvenanceImporter).toHaveBeenCalledOnce();
      await expect(runtimeProvenanceImporter.mock.results[0]!.value).resolves.toMatchObject({
        complete: false,
        indexBundleId: null,
      });
      if (failure === 'withheld-transcript') {
        expect(backend.lastPackage!.observability.captureCoverage).toMatchObject({ value: 'on' });
      }
      expect(backend.calls.at(-1)).toBe('cleanupSession');
      expect(store.getTurnById(turn.id)).toMatchObject({ status: 'failed' });
      expect(
        store
          .listThreadItems(DEFAULT_WORKER_WORKSPACE_ID, DEFAULT_WORKER_THREAD_ID)
          .filter((item) => item.turnId === turn.id && item.type === 'assistant-message')
      ).toEqual([]);
      const workspaceDb = openTestWorkspaceDb(coreDb);
      try {
        expect(listWorkspaceEvidenceBundles(workspaceDb, DEFAULT_WORKER_WORKSPACE_ID)).toEqual([
          expect.objectContaining({
            importStatus: 'quarantined',
            sourceKind: 'worker-runtime-provenance-raw',
          }),
        ]);
        const runtimeEvidence = listWorkspaceRuntimeEvidence(
          workspaceDb,
          DEFAULT_WORKER_WORKSPACE_ID
        ).filter((record) => record.phase === 'transcript-collection');
        expect(runtimeEvidence).toEqual([
          expect.objectContaining({
            outcome: 'failed',
            phase: 'transcript-collection',
          }),
        ]);
        expect(runtimeEvidence[0]?.evidenceBundleIds).toHaveLength(1);
        expect(runtimeEvidence[0]?.errorCode).toBe('worker_runtime_provenance_invalid');
        expect(runtimeEvidence[0]?.workerImage).toBeNull();
        if (failure === 'withheld-transcript') {
          const bundles = listWorkspaceEvidenceBundles(
            workspaceDb,
            workspaceIdForOwner(turn.owner)
          );
          expect(bundles[0]!.rawEvidenceRefs).not.toContainEqual(
            expect.objectContaining({ ref: 'raw/stream-0000.jsonl' })
          );
          expect(bundles[0]!.redactedEvidenceRefs).toEqual([]);
          expect(
            existsSync(
              join(
                dataRoot,
                'workspaces',
                workspaceIdForOwner(turn.owner),
                'evidence',
                'backend',
                bundles[0]!.id,
                'raw',
                'stream-0000.jsonl'
              )
            )
          ).toBe(false);
        }
      } finally {
        closeTestCoreDb(workspaceDb);
      }
    }
  );
});
