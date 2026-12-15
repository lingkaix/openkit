import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { workspaceIdForOwner } from '@openkit/protocol';
import type {
  WorkerCanonicalEventRecord,
  WorkerCapabilityCallSummary,
} from '@openkit/worker-protocol';
import {
  WorkerCanonicalEventRecordSchema,
  WorkerObservationDataSchema,
} from '@openkit/worker-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkerAdapterResult,
  WorkerResidentTurnInput,
} from '../../../../packages/worker-shim/src/adapter-registry.js';
import { deepseekResidentAdapter } from '../../../../packages/worker-shim/src/adapters/deepseek.js';
import {
  createOpenCodeAdapter,
  OPENCODE_PROVIDER_ID,
} from '../../../../packages/worker-shim/src/adapters/opencode.js';
import { PiRuntimeCapture } from '../../../../packages/worker-shim/src/adapters/pi-runtime-capture.js';
import { CodexRuntimeCapture } from '../../../../packages/worker-shim/src/codex-runtime-capture.js';
import {
  RuntimeSemanticCapture,
  runtimeOriginRef,
} from '../../../../packages/worker-shim/src/runtime-capture.js';
import { WorkerTranscriptWriter } from '../../../../packages/worker-shim/src/transcript.js';
import { compactWorkspaceEvidenceBundles, readWorkObservationBody } from '../evidence-bundles.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { readThreadRuntimeActivity, readWorkObservations } from '../storage/work-observations.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { admittedWorkerControlRecorders } from '../test-support/tail-port-a.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import {
  hashWorkerRouteToken,
  WorkerControlGateway,
  WorkerControlGatewayError,
  type WorkerControlLineage,
} from './worker-control-gateway.js';

/**
 * Creates an OpenShell-targeted package fixture for worker control tests.
 *
 * @param suffix Stable suffix used to create a distinct complete lineage.
 * @param dataRoot Optional canonical storage root.
 * @param captureValue Capture policy bound when the fixture Turn is admitted.
 * @param adapter Actual adapter whose native evidence the fixture publishes.
 * @returns Package fixture and lineage expected by the control gateway.
 */
async function createWorkerControlFixture(
  suffix = '1',
  dataRoot?: string,
  captureValue: 'off' | 'on' = 'on',
  adapter: 'codex' | 'deepseek' | 'opencode' | 'pi' = 'codex'
): Promise<{
  environmentPackage: AgentEnvironmentPackage;
  lineage: WorkerControlLineage;
}> {
  const store = await createDemoStore(dataRoot ? { dataRoot } : {});
  if (dataRoot) store.setLiveCaptureCoverage({ scope: 'server', value: captureValue });
  let turn = await store.createTurn(
    'ws_00000000-0000-7000-8000-000000000001',
    'th_00000000-0000-7000-8000-000000000001',
    'Control worker',
    {
      kind: 'user',
      id: 'usr_00000000-0000-7000-8000-000000000001',
    },
    null,
    {
      ...(dataRoot
        ? {
            status: 'pending' as const,
            agentId: 'agent_codex_host',
            executorKind: 'worker' as const,
          }
        : {}),
      turnId: testEntityId('tu', `tu_control_${suffix}`),
    }
  );
  const agentSetup = createTestAgentSetup({ adapter });
  // Codex uses the retained 0.153.4 rollout fixture; the other fixtures use their current pinned formats.
  agentSetup.manifest.runtime.version = {
    codex: '0.153.4',
    deepseek: '0.2.1-rc.5',
    opencode: '2.3.0',
    pi: '1.5.2',
  }[adapter];
  const environmentPackage = await resolveAgentEnvironmentPackage({
    captureCoverage: (await store.getTurnCaptureCoverage(turn.id))!,
    agentSetup,
    launchId: testEntityId('launch', `as_control_${suffix}`),
    triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    backend: {
      kind: 'openshell',
    },
    createdAt: '2026-06-16T00:00:00.000Z',
    requestId: `req_control_${suffix}`,
    turn,
    workspaceCwd: '/workspace/repo',
    workspaceRoots: [],
  });

  if (dataRoot) {
    turn = admitTestWorkerTurn(store, turn, environmentPackage.scope.launchId, {
      environmentPackageSnapshotId: environmentPackage.snapshotId,
    });
    const workspaceDb = openWorkspaceDb(dataRoot, workspaceIdForOwner(turn.owner));
    try {
      // Production retains this exact launch package before any native observation is admitted.
      await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: turn.startedAt!,
        environmentPackage,
      });
    } finally {
      workspaceDb.sqlite.close();
    }
  }
  return {
    environmentPackage: AgentEnvironmentPackageSchema.parse(environmentPackage),
    lineage: {
      launchId: testEntityId('launch', `as_control_${suffix}`),
      packageSnapshotId: environmentPackage.snapshotId,
      requestId: `req_control_${suffix}`,
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: turn.id,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    },
  };
}

const WORKER_CONTROL_TOKEN = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const WORKER_INFERENCE_TOKEN = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const WORKER_CAPABILITY_TOKEN = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';

/** Registers one accepted session with a non-secret binding and distinct raw route tokens. */
function registerAcceptedWorkerSession(
  gateway: WorkerControlGateway,
  environmentPackage: AgentEnvironmentPackage,
  sandboxBindingRef: string
) {
  return gateway.registerSession(environmentPackage, {
    sandboxBindingRef,
    workerCapabilityToken: WORKER_CAPABILITY_TOKEN,
    workerControlToken: WORKER_CONTROL_TOKEN,
    workerInferenceToken: WORKER_INFERENCE_TOKEN,
  });
}

/**
 * Creates a canonical worker event record for gateway append tests.
 *
 * @param lineage Worker lineage bound to the active package snapshot.
 * @param sequence Worker event sequence.
 * @param delta Text delta carried by the event.
 * @returns Canonical worker event record.
 */
function createEventRecord(
  lineage: WorkerControlLineage,
  sequence: number,
  delta = 'hello'
): WorkerCanonicalEventRecord {
  return {
    event: {
      data: {
        delta,
        itemId: testEntityId('it', 'candidate_item_1'),
      },
      type: 'item.delta',
    },
    kind: 'event',
    lineage,
    schemaVersion: 1,
    sequence,
  };
}

/**
 * Creates a product-safe capability summary record for gateway tests.
 *
 * @param lineage Worker lineage bound to the active package snapshot.
 * @param sequence Worker sequence.
 * @returns Capability summary record.
 */
function createCapabilitySummary(
  lineage: WorkerControlLineage,
  sequence: number
): WorkerCapabilityCallSummary {
  return {
    capabilityCallId: testEntityId('cap', 'capability_1'),
    diagnostics: [],
    family: 'knowledge.search',
    inputSummary: 'Search project knowledge.',
    lineage,
    outputSummary: 'Returned one entry.',
    schemaVersion: 1,
    sequence,
    status: 'succeeded',
  };
}

/** Builds one canonical non-initial heartbeat request for direct gateway tests. */
function heartbeatRequest(
  authorization: string,
  lineage: WorkerControlLineage,
  sequence: number,
  message?: string
) {
  return {
    authorization,
    body: { ...(message ? { message } : {}), status: 'running' as const },
    lineage,
    operation: 'heartbeat' as const,
    schemaVersion: 2 as const,
    sequence,
  };
}

describe('descriptive admission normalization', () => {
  it('persists and publishes only the parsed event and capability core and ignores extension-only replay changes', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture('extensions');
    const persisted: unknown[] = [];
    const gateway = new WorkerControlGateway({
      createToken: () => 'token_extensions',
      acceptedRecordRecorder: {
        record: (value) => {
          persisted.push(value);
        },
      },
    });
    const registration = gateway.registerSession(environmentPackage);
    const authorization = `Bearer ${registration.token}`;
    const event = createEventRecord(lineage, 1);
    const summary = createCapabilitySummary(lineage, 1);
    await gateway.appendEvent({
      authorization,
      lineage,
      record: {
        ...event,
        futureNote: 'ignored',
        event: { ...event.event, futureNote: 'ignored' },
      },
    });
    await gateway.recordCapabilitySummary({
      authorization,
      lineage,
      summary: {
        ...summary,
        futureNote: 'ignored',
        diagnostics: [{ code: 'ok', message: 'safe', futureNote: 'ignored' }],
      },
    });
    expect(
      await gateway.appendEvent({
        authorization,
        lineage,
        record: { ...event, futureNote: 'changed' },
      })
    ).toMatchObject({ accepted: true });
    expect(gateway.getSessionSnapshot(environmentPackage.snapshotId)?.events).toEqual([event]);
    expect(gateway.getSessionSnapshot(environmentPackage.snapshotId)?.capabilitySummaries).toEqual([
      { ...summary, diagnostics: [{ code: 'ok', message: 'safe' }] },
    ]);
    expect(persisted).toEqual([
      expect.objectContaining({ record: event }),
      expect.objectContaining({
        record: { ...summary, diagnostics: [{ code: 'ok', message: 'safe' }] },
      }),
    ]);
    expect(JSON.stringify(persisted)).not.toContain('futureNote');
    await expect(
      gateway.appendEvent({
        authorization,
        lineage,
        record: {
          ...event,
          sequence: 2,
          event: { type: 'invented', data: {} },
        },
      })
    ).rejects.toThrow('canonical schema validation');
    await expect(
      gateway.recordCapabilitySummary({
        authorization,
        lineage,
        summary: {
          ...summary,
          sequence: 2,
          family: 'invented',
        },
      })
    ).rejects.toThrow('canonical schema validation');
    expect(persisted).toHaveLength(2);
  });
});

describe('WorkerControlGateway', () => {
  it.each(['accept', 'deny', 'timeout'] as const)(
    'routes event authority across a delayed Worker ACK (%s)',
    async (outcome) => {
      const { environmentPackage, lineage } = await createWorkerControlFixture();
      const acknowledgement = Promise.withResolvers<void>();
      const signal = new AbortController().signal;
      let held = true;
      const unavailable = () =>
        new WorkerControlGatewayError(
          'worker_observation_storage_unavailable',
          'Worker observation storage is unavailable.',
          503
        );
      const resolveTokenBinding = vi.fn(() => {
        if (held) throw unavailable();
        return outcome === 'deny'
          ? ({ status: 'rejected', reason: 'attempt-not-live' } as const)
          : ({ status: 'accepted' } as const);
      });
      const publishControlOperation = vi.fn(async () => ({
        duplicate: false,
        nextExpectedSequence: 4,
      }));
      const gateway = new WorkerControlGateway({
        resolveTokenBinding,
        publishControlOperation,
        async afterWorkerControlAcknowledgement(read, requestSignal) {
          expect(requestSignal).toBe(signal);
          await acknowledgement.promise;
          if (outcome === 'timeout') throw unavailable();
          return read();
        },
      });
      const registration = registerAcceptedWorkerSession(
        gateway,
        environmentPackage,
        'binding:ack'
      );
      const result = Promise.resolve().then(() =>
        gateway.appendEvent({
          authorization: `Bearer ${registration.token}`,
          lineage,
          record: createEventRecord(lineage, 3),
          signal,
        })
      );
      void result.catch(() => undefined);
      await Promise.resolve();
      expect(resolveTokenBinding).not.toHaveBeenCalled();
      expect(publishControlOperation).not.toHaveBeenCalled();
      held = false;
      acknowledgement.resolve();

      if (outcome === 'accept') {
        await expect(result).resolves.toMatchObject({ accepted: true, nextExpectedSequence: 4 });
        expect(publishControlOperation).toHaveBeenCalledTimes(1);
      } else {
        await expect(result).rejects.toMatchObject(
          outcome === 'deny'
            ? { code: 'worker_control_lease_not_live', status: 403 }
            : { code: 'worker_observation_storage_unavailable', status: 503 }
        );
        expect(publishControlOperation).not.toHaveBeenCalled();
      }
      expect(resolveTokenBinding).toHaveBeenCalledTimes(outcome === 'timeout' ? 0 : 1);
    }
  );

  it.each(
    (['codex', 'opencode', 'pi', 'deepseek'] as const).flatMap((adapter) =>
      (['off', 'on'] as const).map((value) => ({ adapter, value }))
    )
  )(
    'retains $adapter capture with bodies $value after native and transcript removal',
    async ({ adapter, value }) => {
      const root = mkdtempSync(join(tmpdir(), 'openkit-adapter-retention-'));
      const fixture = await createWorkerControlFixture(
        `retention-${adapter}-${value}`,
        root,
        value,
        adapter
      );
      let coreDb = openCoreDb(root);
      applyMigrations(coreDb);
      await openAdmittedTestNanoHost(coreDb);
      let workspaceDb = openWorkspaceDb(root, fixture.lineage.workspaceId);
      const gateway = new WorkerControlGateway({
        resolveTokenBinding: () => ({ status: 'accepted' }),
        ...admittedWorkerControlRecorders(coreDb),
      });
      registerAcceptedWorkerSession(gateway, fixture.environmentPackage, 'binding:retention');
      const nativeRoot = join(root, 'native');
      const sessionDir = join(root, 'transcript');
      mkdirSync(nativeRoot, { recursive: true });
      vi.stubEnv('HOME', nativeRoot);
      const writer = new WorkerTranscriptWriter({
        lineage: fixture.lineage,
        sessionDir,
        appendEvent: async (record) => {
          await gateway.appendEvent({
            authorization: `Bearer ${WORKER_CONTROL_TOKEN}`,
            lineage: fixture.lineage,
            record,
          });
        },
      });
      const runtimeCapture = {
        packageSnapshotId: fixture.lineage.packageSnapshotId,
        captureCoverage: fixture.environmentPackage.observability.captureCoverage,
        nativeLogMaxBytes: fixture.environmentPackage.observability.evidence.nativeLogMaxBytes,
        authoredVersion: fixture.environmentPackage.agent.runtimeVersion,
        credentialValues: [],
        emit: (record: Parameters<typeof writer.writeObservation>[0], body?: Uint8Array) =>
          writer.writeObservation(record, body),
      };
      const text = '  Retained outward answer 世界\n';
      const args = { command: 'echo retained' };
      const result = { text: 'Retained tool result' };
      let stop: (() => Promise<void>) | undefined;
      try {
        if (adapter === 'codex') {
          const capture = await CodexRuntimeCapture.create(runtimeCapture, nativeRoot, '0.153.4');
          stop = () => capture.invalidate();
          mkdirSync(join(nativeRoot, 'sessions'), { recursive: true });
          writeFileSync(
            join(nativeRoot, 'sessions', 'rollout-root.jsonl'),
            `${JSON.stringify({
              type: 'session_meta',
              payload: { id: 'root', session_id: 'root', cli_version: '0.153.4' },
            })}\n`
          );
          await capture.writeStdout(
            Buffer.from(`${JSON.stringify({ type: 'thread.started', thread_id: 'root' })}\n`)
          );
          // The real collector reads the new rollout tail; this is not a fabricated observation.
          writeFileSync(
            join(nativeRoot, 'sessions', 'rollout-root.jsonl'),
            `${[
              {
                type: 'session_meta',
                payload: { id: 'root', session_id: 'root', cli_version: '0.153.4' },
              },
              {
                type: 'response_item',
                payload: {
                  type: 'function_call',
                  call_id: 'call',
                  name: 'shell',
                  arguments: JSON.stringify(args),
                },
              },
              {
                type: 'response_item',
                payload: {
                  type: 'function_call_output',
                  call_id: 'call',
                  output: JSON.stringify(result),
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
              },
            ]
              .map((frame) => JSON.stringify(frame))
              .join('\n')}\n`
          );
          await capture.finalize();
        } else if (adapter === 'pi') {
          const capture = new PiRuntimeCapture(runtimeCapture, fixture.lineage.turnId);
          stop = async () => capture.abandon();
          const path = join(nativeRoot, 'events.json');
          writeFileSync(
            path,
            JSON.stringify([
              { type: 'tool_execution_start', toolCallId: 'call', toolName: 'shell', args },
              {
                type: 'tool_execution_end',
                toolCallId: 'call',
                toolName: 'shell',
                result,
                isError: false,
              },
              {
                type: 'message_end',
                message: {
                  role: 'assistant',
                  stopReason: 'stop',
                  content: [
                    { type: 'text', text },
                    { type: 'thinking', thinking: 'private reasoning' },
                  ],
                },
              },
            ])
          );
          await capture.start();
          for (const frame of JSON.parse(readFileSync(path, 'utf8'))) capture.observe(frame);
          await capture.finalize('completed', null);
        } else {
          const loopback = {
            inferenceBaseUrl: 'http://127.0.0.1:9',
            inferenceCredential: WORKER_INFERENCE_TOKEN,
            capabilityBaseUrl: 'http://127.0.0.1:9',
            capabilityCredential: WORKER_CAPABILITY_TOKEN,
          };
          const route = {
            credentialVisibility: 'placeholder' as const,
            endpoint: {
              kind: 'openai-compatible' as const,
              upstream: { kind: 'nanocore-gateway' as const },
              workerBaseUrl: loopback.inferenceBaseUrl,
            },
            id: 'worker-inference',
            model: 'prompt-model',
            providerInstanceId: 'provider-evidence',
          };
          const input: WorkerResidentTurnInput = {
            allowedLlmRoutes: [route],
            llmRoute: route,
            mcpServerIds: [],
            skillTargetPaths: [],
            runtimeCapture,
            turnId: fixture.lineage.turnId,
            turnInput: 'Control worker',
            turnDirectory: join(nativeRoot, 'turn'),
            workingDirectory: nativeRoot,
          };
          const openInput = {
            launchId: fixture.lineage.launchId,
            controlRoot: join(nativeRoot, 'control'),
            stateRoot: join(nativeRoot, 'state'),
            environment: { HOME: nativeRoot },
            loopback,
            resumeReference: null,
          };
          mkdirSync(openInput.stateRoot, { recursive: true });
          mkdirSync(openInput.controlRoot, { recursive: true });
          if (adapter === 'deepseek') {
            const session = await deepseekResidentAdapter.openSession(openInput);
            stop = () => session.close();
            // Inject ACP frames beyond the production collector. This does not qualify native launch or terminal proof.
            const native = session as unknown as {
              sessionId: string;
              beginTurn(input: WorkerResidentTurnInput): {
                settled: Promise<WorkerAdapterResult>;
                finish(reason: string, failed: boolean): void;
              };
              classifyNativeLine(line: string): string | null;
              onUpdate(params: { sessionId: string; update: object }): void;
            };
            native.sessionId = 'native-session';
            const active = native.beginTurn(input);
            const path = join(nativeRoot, 'updates.json');
            writeFileSync(
              path,
              JSON.stringify([
                {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'call',
                  status: 'pending',
                  rawInput: args,
                },
                {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'call',
                  status: 'completed',
                  rawOutput: result,
                },
                { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
              ])
            );
            for (const update of JSON.parse(readFileSync(path, 'utf8'))) {
              const params = { sessionId: 'native-session', update };
              const line = native.classifyNativeLine(
                JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params })
              );
              if (line !== null) native.onUpdate(params);
            }
            active.finish('end_turn', false);
            expect(await active.settled).toMatchObject({ status: 'completed' });
          } else {
            let prompted = false;
            let sourceAvailable = true;
            const child = Object.assign(new EventEmitter(), {
              exitCode: null as number | null,
              signalCode: null,
              pid: 424242,
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              stdin: Object.assign(new EventEmitter(), { end: () => child.kill() }),
              kill: () => {
                child.exitCode = 0;
                child.stdout.emit('end');
                child.stderr.emit('end');
                child.emit('exit', 0, null);
                child.emit('close', 0, null);
                return true;
              },
            });
            const historyPath = join(nativeRoot, 'messages.json');
            writeFileSync(
              historyPath,
              JSON.stringify([
                { id: 'user', type: 'user' },
                {
                  id: 'answer',
                  type: 'assistant',
                  finish: 'stop',
                  content: [
                    { type: 'text', text },
                    { type: 'reasoning', text: 'private reasoning' },
                    {
                      type: 'tool',
                      id: 'call',
                      name: 'shell',
                      state: {
                        status: 'completed',
                        input: args,
                        content: [{ type: 'text', text: result.text }],
                      },
                    },
                  ],
                },
                { id: 'idle', type: 'idle', outcome: 'succeeded' },
              ])
            );
            const client = {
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
                mcp: { add: async () => undefined },
                session: { wait: async () => undefined },
              },
              mcp: {
                list: async () => ({ data: [] }),
                remove: async () => undefined,
              },
              message: {
                list: async ({ order }: { order?: 'asc' | 'desc' }) => {
                  if (!sourceAvailable) throw new Error('Native history is unavailable');
                  const rows = prompted ? JSON.parse(readFileSync(historyPath, 'utf8')) : [];
                  return {
                    cursor: {},
                    data: order === 'desc' ? rows.reverse() : rows,
                  };
                },
              },
              permission: { list: async () => [] },
              session: {
                update: async () => undefined,
                create: async () => ({ id: 'native-session' }),
                form: { list: async () => [] },
                get: async () => ({
                  id: 'native-session',
                  model: { id: 'prompt-model', providerID: OPENCODE_PROVIDER_ID },
                  time: prompted ? { idle: Number.MAX_SAFE_INTEGER } : {},
                  ...(prompted ? { outcome: 'succeeded' } : {}),
                }),
                switchModel: async () => undefined,
                interrupt: async () => undefined,
                move: async () => undefined,
                prompt: async () => {
                  prompted = true;
                  return { id: 'user' };
                },
              },
            };
            const adapter = createOpenCodeAdapter({
              loadClient: async () =>
                ({ OpenCode: { make: () => client } }) as unknown as Awaited<
                  ReturnType<NonNullable<Parameters<typeof createOpenCodeAdapter>[0]['loadClient']>>
                >,
              resolveBinary: () => '/unused',
              spawnServer: () => {
                setTimeout(
                  () =>
                    child.stdout.emit(
                      'data',
                      Buffer.from('server listening on http://127.0.0.1:9\n')
                    ),
                  0
                );
                return child as unknown as ChildProcess;
              },
            });
            const session = await adapter.openSession(openInput);
            stop = async () => {
              sourceAvailable = false;
              await session.close();
            };
            expect(await (await session.startTurn(input)).settled).toMatchObject({
              status: 'completed',
            });
          }
        }
        await stop?.();
        stop = undefined;
        // Core must not fall back to either native history or the shim's retained local files.
        rmSync(nativeRoot, { recursive: true, force: true });
        rmSync(sessionDir, { recursive: true, force: true });
        expect(existsSync(nativeRoot) || existsSync(sessionDir)).toBe(false);
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
        coreDb = openCoreDb(root);
        workspaceDb = openWorkspaceDb(root, fixture.lineage.workspaceId);
        const rows = readWorkObservations(workspaceDb, fixture.lineage);
        const observations = rows
          .filter((row) => row.type === 'runtime.observed')
          .map((row) => ({ row, data: WorkerObservationDataSchema.parse(row.payload) }));
        expect(observations.map(({ data }) => data.fact)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind: 'assistant', phase: 'completed' }),
            expect.objectContaining({ kind: 'tool', phase: 'completed' }),
            expect.objectContaining({
              kind: 'coverage',
              family: 'primary-content',
              coverage: 'ended',
            }),
          ])
        );
        expect(JSON.stringify(rows)).not.toContain('private reasoning');
        const publications = rows.filter((row) => row.type === 'content.published');
        if (value === 'off') {
          expect(publications).toHaveLength(0);
          expect(observations.map(({ data }) => data.fact)).toContainEqual(
            expect.objectContaining({
              kind: 'coverage',
              family: 'primary-content',
              coverage: 'off',
            })
          );
          expect(observations.some(({ data }) => data.content.state === 'off')).toBe(true);
          expect(
            observations
              .filter(({ data }) => data.fact.kind === 'assistant' || data.fact.kind === 'tool')
              .every(({ data }) => ['off', 'not-applicable'].includes(data.content.state))
          ).toBe(true);
        } else {
          const retained = publications.map((publication) => {
            const parent = observations.find(({ row }) => row.id === publication.parent)!;
            const ref = publication.refs![0]!;
            return {
              boundary:
                parent.data.content.state === 'expected' ? parent.data.content.boundary : null,
              text: readWorkObservationBody(workspaceDb, {
                ...fixture.lineage,
                bundleId: ref.locator,
                createdAt: parent.row.ts,
                sha256: ref.digest!,
              })?.toString('utf8'),
            };
          });
          // Native evidence is verbatim; the exclusion applies only to the outward projection.
          expect(
            retained
              .filter((body) =>
                [
                  'runtime.assistant.text',
                  'runtime.tool.arguments',
                  'runtime.tool.result',
                ].includes(body.boundary ?? '')
              )
              .map((body) => body.text)
              .join('')
          ).not.toContain('private reasoning');
          expect(retained).toEqual(
            expect.arrayContaining([
              { boundary: 'runtime.assistant.text', text },
              { boundary: 'runtime.tool.arguments', text: JSON.stringify(args) },
              {
                boundary: 'runtime.tool.result',
                text:
                  adapter === 'opencode'
                    ? JSON.stringify([{ type: 'text', text: result.text }])
                    : JSON.stringify(result),
              },
            ])
          );
        }
      } finally {
        try {
          await stop?.();
        } finally {
          if (workspaceDb.sqlite.open) workspaceDb.sqlite.close();
          if (coreDb.sqlite.open) coreDb.sqlite.close();
          await shutdownControlStoreWorkerClient();
          rmSync(root, { recursive: true, force: true });
          vi.unstubAllEnvs();
        }
      }
    }
  );

  it('persists rejected tool arguments and results under their exact expected observations', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-rejected-observation-'));
    const fixture = await createWorkerControlFixture('rejected-observation', root);
    const coreDb = openCoreDb(root);
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    const workspaceDb = openWorkspaceDb(root, fixture.lineage.workspaceId);
    const gateway = new WorkerControlGateway({
      resolveTokenBinding: () => ({ status: 'accepted' }),
      ...admittedWorkerControlRecorders(coreDb),
    });
    registerAcceptedWorkerSession(gateway, fixture.environmentPackage, 'binding:rejected');
    const writer = new WorkerTranscriptWriter({
      lineage: fixture.lineage,
      sessionDir: join(root, 'worker-session'),
      appendEvent: async (record) => {
        await gateway.appendEvent({
          authorization: `Bearer ${WORKER_CONTROL_TOKEN}`,
          lineage: fixture.lineage,
          record,
        });
      },
    });
    const capture = new RuntimeSemanticCapture({
      packageSnapshotId: fixture.lineage.packageSnapshotId,
      captureCoverage: { scope: 'server', value: 'on' },
      credentialValues: ['known-secret-value'],
      emit: (record, body) => writer.writeObservation(record, body),
    });
    try {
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
      const rows = readWorkObservations(workspaceDb, fixture.lineage);
      const observed = rows
        .filter((row) => row.type === 'runtime.observed')
        .map((row) => ({ row, data: WorkerObservationDataSchema.parse(row.payload) }))
        .filter(({ data }) => data.fact.kind === 'tool' && data.fact.callRef === 'same-call');
      const expected = observed.filter(({ data }) => data.content.state === 'expected');
      expect(expected).toHaveLength(4);
      expect(
        expected.map(({ data }) => data.content.state === 'expected' && data.content.boundary)
      ).toEqual([
        'runtime.tool.arguments',
        'runtime.tool.arguments',
        'runtime.tool.result',
        'runtime.tool.result',
      ]);
      const unavailable = observed.filter(
        ({ data }) =>
          data.content.state === 'unavailable' && data.content.reason === 'credential-excluded'
      );
      expect(unavailable).toHaveLength(4);
      expect(unavailable.map(({ row }) => row.parent).sort()).toEqual(
        expected.map(({ row }) => row.id).sort()
      );
      expect(rows.some((row) => row.type === 'content.published')).toBe(false);
      expect(JSON.stringify(rows)).not.toContain('known-secret-value');
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects an unavailability anchor to earlier content-free metadata in the same package', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-rejected-anchor-'));
    const fixture = await createWorkerControlFixture('rejected-anchor', root);
    const coreDb = openCoreDb(root);
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    const workspaceDb = openWorkspaceDb(root, fixture.lineage.workspaceId);
    const gateway = new WorkerControlGateway({
      resolveTokenBinding: () => ({ status: 'accepted' }),
      ...admittedWorkerControlRecorders(coreDb),
    });
    registerAcceptedWorkerSession(gateway, fixture.environmentPackage, 'binding:rejected-anchor');
    const send = (sequence: number, data: ReturnType<typeof WorkerObservationDataSchema.parse>) =>
      gateway.appendEvent({
        authorization: `Bearer ${WORKER_CONTROL_TOKEN}`,
        lineage: fixture.lineage,
        record: {
          kind: 'event',
          schemaVersion: 1,
          lineage: fixture.lineage,
          sequence,
          event: { type: 'observation.recorded', data },
        },
      });
    const fact = {
      kind: 'tool' as const,
      runtimeOriginRef: null,
      callRef: 'same-call',
      phase: 'updated' as const,
    };
    try {
      const progress = WorkerObservationDataSchema.parse({
        observationId: 'obs_progress',
        sourceRef: 'source',
        sourceSequence: 0,
        observedAt: '2026-09-22T00:00:00.000Z',
        fact,
        content: { state: 'not-applicable' },
      });
      expect((await send(0, progress)).accepted).toBe(true);
      const before = readWorkObservations(workspaceDb, fixture.lineage);
      expect(before).toHaveLength(1);
      const invalid = WorkerObservationDataSchema.parse({
        observationId: 'obs_unavailable',
        sourceRef: 'source',
        sourceSequence: 1,
        observedAt: '2026-09-22T00:00:01.000Z',
        fact,
        content: {
          state: 'unavailable',
          reason: 'credential-excluded',
          expectedObservationId: progress.observationId,
        },
      });
      await expect(send(1, invalid)).rejects.toThrow();
      expect(readWorkObservations(workspaceDb, fixture.lineage)).toEqual(before);
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { gapRejected: false, label: 'persisted gap' },
    { gapRejected: true, label: 'rejected gap append' },
  ])(
    'keeps native outcome separate from a $label after a source ancestry fault',
    async ({ gapRejected }) => {
      const root = mkdtempSync(join(tmpdir(), 'openkit-ancestry-outcome-'));
      const fixture = await createWorkerControlFixture('ancestry-outcome', root);
      const coreDb = openCoreDb(root);
      applyMigrations(coreDb);
      await openAdmittedTestNanoHost(coreDb);
      const workspaceDb = openWorkspaceDb(root, fixture.lineage.workspaceId);
      const committed: unknown[] = [];
      const gateway = new WorkerControlGateway({
        resolveTokenBinding: () => ({ status: 'accepted' }),
        onFinalStatusCommitted: (input) => committed.push(input),
        ...admittedWorkerControlRecorders(coreDb),
      });
      registerAcceptedWorkerSession(
        gateway,
        fixture.environmentPackage,
        'binding:ancestry-outcome'
      );
      let gapAppendAttempted = false;
      const writer = new WorkerTranscriptWriter({
        lineage: fixture.lineage,
        sessionDir: join(root, 'worker-session'),
        appendEvent: async (record) => {
          if (
            record.event.type === 'observation.recorded' &&
            record.event.data.fact.kind === 'coverage' &&
            record.event.data.fact.coverage === 'unavailable'
          ) {
            gapAppendAttempted = true;
            if (gapRejected) throw new Error('injected required gap append rejection');
          }
          await gateway.appendEvent({
            authorization: `Bearer ${WORKER_CONTROL_TOKEN}`,
            lineage: fixture.lineage,
            record,
          });
        },
      });
      const home = join(root, 'native-home');
      mkdirSync(join(home, 'sessions'), { recursive: true });
      const capture = await CodexRuntimeCapture.create(
        {
          packageSnapshotId: fixture.lineage.packageSnapshotId,
          captureCoverage: { scope: 'server', value: 'on' },
          nativeLogMaxBytes: fixture.environmentPackage.observability.evidence.nativeLogMaxBytes,
          authoredVersion: fixture.environmentPackage.agent.runtimeVersion,
          credentialValues: [],
          emit: (record, body) => writer.writeObservation(record, body),
        },
        home,
        '0.153.4'
      );
      try {
        writeFileSync(
          join(home, 'sessions', 'rollout-root.jsonl'),
          `${JSON.stringify({ type: 'session_meta', payload: { id: 'root', session_id: 'root', cli_version: '0.153.4' } })}\n`
        );
        const frame = (value: unknown) => `${JSON.stringify(value)}\n`;
        await capture.writeStdout(
          Buffer.from(frame({ type: 'thread.started', thread_id: 'root' }))
        );
        const fault = Buffer.from(
          frame({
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
        );
        if (gapRejected) {
          await expect(capture.writeStdout(fault)).rejects.toThrow(
            'injected required gap append rejection'
          );
          expect(gapAppendAttempted).toBe(true);
          await expect(capture.finalize()).rejects.toThrow(
            'injected required gap append rejection'
          );
          expect(
            readWorkObservations(workspaceDb, fixture.lineage).some(
              (row) =>
                row.type === 'runtime.observed' &&
                (row.payload.fact as { coverage?: string }).coverage === 'unavailable'
            )
          ).toBe(false);
        } else {
          await capture.writeStdout(fault);
          expect(gapAppendAttempted).toBe(true);
          expect(
            readWorkObservations(workspaceDb, fixture.lineage).some(
              (row) =>
                row.type === 'runtime.observed' &&
                (row.payload.fact as { coverage?: string }).coverage === 'unavailable'
            )
          ).toBe(true);
          await capture.finalize();
          const terminal = await writer.writeTerminalOutcome({
            status: 'completed',
            stopReason: 'completed',
          });
          await gateway.recordFinalStatus({
            authorization: `Bearer ${WORKER_CONTROL_TOKEN}`,
            lineage: fixture.lineage,
            sequence: terminal.sequence,
            status: 'completed',
            stopReason: 'completed',
          });
          expect(committed).toEqual([
            expect.objectContaining({ eventType: 'turn.completed', lineage: fixture.lineage }),
          ]);
        }
      } finally {
        // Finalization above has drained or reported failure; cleanup must not publish after terminal sealing.
        capture.abandon();
        if (gapRejected)
          await writer.writeTerminalOutcome({ status: 'failed', stopReason: 'error' });
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
        await shutdownControlStoreWorkerClient();
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it('retains live nested Codex producer content through the real codec, restart, publication and timeline', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-live-observation-'));
    const fixture = await createWorkerControlFixture('capture', root);
    let coreDb = openCoreDb(root);
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    const makeGateway = () => {
      const gateway = new WorkerControlGateway({
        resolveTokenBinding: () => ({ status: 'accepted' }),
        ...admittedWorkerControlRecorders(coreDb),
      });
      registerAcceptedWorkerSession(gateway, fixture.environmentPackage, 'binding:capture');
      return gateway;
    };
    let gateway = makeGateway();
    const bytes = Buffer.from('Preserved outward response 世界\n'.repeat(2000));
    const chunkSize = 48 * 1024;
    const replayFrames: WorkerCanonicalEventRecord[] = [];
    let restartedAfterStaging = false;
    let retriedPublication = false;
    const send = (record: unknown) =>
      gateway.appendEvent({
        authorization: `Bearer ${WORKER_CONTROL_TOKEN}`,
        lineage: fixture.lineage,
        record,
      });
    let workspaceDb = openWorkspaceDb(root, fixture.lineage.workspaceId);
    const sessionDir = join(root, 'worker-session');
    const home = join(root, 'native-home');
    mkdirSync(join(home, 'sessions'), { recursive: true });
    const writer = new WorkerTranscriptWriter({
      lineage: fixture.lineage,
      sessionDir,
      appendEvent: async (record) => {
        if (record.event.type === 'observation.content.chunk') {
          replayFrames.push(record);
          if (record.event.data.chunkIndex === 1 && !retriedPublication) {
            // The accepted-record table lives in the admitted NanoHost file after K8.
            await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
              sqlite.exec(
                "CREATE TRIGGER fail_receipt BEFORE INSERT ON worker_control_records BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END"
              )
            );
            await expect(send(record)).rejects.toThrow('injected receipt failure');
            await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
              sqlite.exec('DROP TRIGGER fail_receipt')
            );
            coreDb.sqlite.close();
            coreDb = openCoreDb(root);
            gateway = makeGateway();
            retriedPublication = true;
          }
        }
        await send(record);
        if (record.event.type === 'observation.content.chunk' && !restartedAfterStaging) {
          expect(
            readWorkObservations(workspaceDb, fixture.lineage).some(
              (row) => row.type === 'content.published'
            )
          ).toBe(false);
          coreDb.sqlite.close();
          coreDb = openCoreDb(root);
          gateway = makeGateway();
          expect((await send(record)).accepted).toBe(true);
          restartedAfterStaging = true;
        }
      },
    });
    let captureFailure: unknown;
    const capture = await CodexRuntimeCapture.create(
      {
        packageSnapshotId: fixture.lineage.packageSnapshotId,
        captureCoverage: { scope: 'server', value: 'on' },
        nativeLogMaxBytes: fixture.environmentPackage.observability.evidence.nativeLogMaxBytes,
        authoredVersion: fixture.environmentPackage.agent.runtimeVersion,
        credentialValues: [],
        emit: (record, body) =>
          writer.writeObservation(record, body).catch((error: unknown) => {
            captureFailure = error;
            throw error;
          }),
      },
      home,
      '0.153.4'
    );
    // Same pinned rollout metadata and native frame shapes as worker-shim's nested live fixture.
    const lines = (...records: unknown[]) =>
      `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
    const meta = (id: string, parent?: string) => ({
      type: 'session_meta',
      payload: {
        id,
        session_id: 'root',
        cli_version: '0.153.4',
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
    });
    try {
      writeFileSync(join(home, 'sessions', 'rollout-root.jsonl'), lines(meta('root')));
      await capture.writeStdout(
        Buffer.from(
          lines(
            { type: 'thread.started', thread_id: 'root' },
            {
              type: 'item.completed',
              item: {
                type: 'collab_tool_call',
                id: 'spawn-one',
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
      writeFileSync(
        join(home, 'sessions', 'rollout-child.jsonl'),
        lines(meta('child', 'root'), {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            channel: 'final',
            content: [{ type: 'output_text', text: bytes.toString('utf8') }],
          },
        })
      );
      writeFileSync(
        join(home, 'sessions', 'rollout-grandchild.jsonl'),
        lines(meta('grandchild', 'child'), {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            channel: 'final',
            content: [{ type: 'output_text', text: 'Nested outward result' }],
          },
        })
      );
      const grandchildRef = runtimeOriginRef(fixture.lineage.packageSnapshotId, 'grandchild');
      await vi.waitFor(
        () => {
          if (captureFailure) throw captureFailure;
          const rows = readWorkObservations(workspaceDb, fixture.lineage);
          const message = rows.find(
            (row) =>
              (row.payload.fact as { runtimeOriginRef?: string; kind?: string } | undefined)
                ?.runtimeOriginRef === grandchildRef &&
              (row.payload.fact as { kind?: string }).kind === 'assistant'
          );
          expect(
            rows.some((row) => row.type === 'content.published' && row.parent === message?.id)
          ).toBe(true);
        },
        { timeout: 5000 }
      );
      await capture.invalidate();
      expect(writer.eventTranscriptSealed).toBe(false);
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              "SELECT COUNT(*) AS count FROM worker_control_records WHERE operation = 'final_status'"
            )
            .get()
        )
      ).toEqual({ count: 0 });
      expect(restartedAfterStaging && retriedPublication).toBe(true);
      workspaceDb.sqlite.close();
      workspaceDb = openWorkspaceDb(root, fixture.lineage.workspaceId);
      const rows = readWorkObservations(workspaceDb, fixture.lineage);
      const initial = rows.find(
        (row) =>
          (row.payload.fact as { kind?: string; runtimeOriginRef?: string } | undefined)?.kind ===
            'assistant' &&
          (row.payload.fact as { runtimeOriginRef?: string }).runtimeOriginRef ===
            runtimeOriginRef(fixture.lineage.packageSnapshotId, 'child')
      )!;
      const publication = rows.find(
        (row) => row.type === 'content.published' && row.parent === initial.id
      )!;
      const ref = publication.refs![0]!;
      expect(
        readWorkObservationBody(workspaceDb, {
          ...fixture.lineage,
          bundleId: ref.locator,
          createdAt: initial.ts,
          sha256: ref.digest!,
        })
      ).toEqual(bytes);
      expect((await send(replayFrames[0]!)).accepted).toBe(true);
      expect(readWorkObservations(workspaceDb, fixture.lineage)).toEqual(rows);
      const activity = readThreadRuntimeActivity(workspaceDb, {
        threadId: fixture.lineage.threadId,
        turnIds: [fixture.lineage.turnId],
      })[0]!;
      expect(
        activity.entries.find((entry) => entry.label === 'Child 2: response completed')
      ).toMatchObject({ kind: 'result', textTruncated: false });
      expect(activity.entries.some((entry) => entry.text?.includes('Nested outward result'))).toBe(
        false
      );
      expect(
        activity.entries.find((entry) => entry.label === 'Child 1: response completed')
      ).toMatchObject({ kind: 'result', textTruncated: false });
      expect(
        activity.entries.some((entry) =>
          entry.text?.includes(bytes.toString('utf8').slice(0, 1000))
        )
      ).toBe(false);
      expect(activity.entries.filter((entry) => entry.kind === 'child-started')).toHaveLength(2);
      const receipts = JSON.stringify(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT record_json FROM worker_control_records').all()
        )
      );
      const fingerprints = JSON.stringify(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite.prepare('SELECT fingerprint FROM worker_control_sequence_fingerprints').all()
        )
      );
      for (const persisted of [
        receipts,
        fingerprints,
        JSON.stringify(gateway.getSessionSnapshot(fixture.lineage.packageSnapshotId)),
      ]) {
        expect(persisted).not.toContain('Preserved outward response');
        expect(persisted).not.toContain(bytes.subarray(0, chunkSize).toString('base64'));
      }
      expect(readFileSync(join(sessionDir, 'events.jsonl'), 'utf8')).not.toContain(
        'observation.content.chunk'
      );
      const replayState = () =>
        JSON.stringify({
          rows: readWorkObservations(workspaceDb, fixture.lineage),
          receipts: readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite.prepare('SELECT * FROM worker_control_records').all()
          ),
          fingerprints: readAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite.prepare('SELECT * FROM worker_control_sequence_fingerprints').all()
          ),
          session: gateway.getSessionSnapshot(fixture.lineage.packageSnapshotId),
          bodies: rows
            .filter((row) => row.type === 'content.published')
            .flatMap((row) =>
              row.refs!.map((bodyRef) =>
                readWorkObservationBody(workspaceDb, {
                  ...fixture.lineage,
                  bundleId: bodyRef.locator,
                  createdAt: rows.find((parent) => parent.id === row.parent)!.ts,
                  sha256: bodyRef.digest!,
                })!.toString('base64')
              )
            ),
        });
      const beforeChangedReplay = replayState();
      const changed = structuredClone(replayFrames[0]!);
      if (changed.event.type !== 'observation.content.chunk')
        throw new Error('Missing codec content frame');
      const changedBytes = Buffer.from(changed.event.data.data, 'base64');
      changedBytes[0] = changedBytes[0]! ^ 1;
      changed.event.data.data = changedBytes.toString('base64');
      expect(WorkerCanonicalEventRecordSchema.safeParse(changed).success).toBe(true);
      await expect(async () => send(changed)).rejects.toThrow(Error);
      expect(replayState()).toBe(beforeChangedReplay);
      expect((await send(replayFrames[0]!)).accepted).toBe(true);
      expect(replayState()).toBe(beforeChangedReplay);
      compactWorkspaceEvidenceBundles({
        workspaceDb,
        workspaceId: fixture.lineage.workspaceId,
        olderThan: '9999-01-01T00:00:00.000Z',
      });
      expect((await send(replayFrames[0]!)).accepted).toBe(true);
      expect(
        readWorkObservationBody(workspaceDb, {
          ...fixture.lineage,
          bundleId: ref.locator,
          createdAt: initial.ts,
          sha256: ref.digest!,
        })
      ).toBeNull();
    } finally {
      await capture.invalidate();
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('authenticates sandbox tokens and records live heartbeat plus artifact notices', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({
      createToken: () => 'token_control_1',
      now: () => '2026-06-16T00:00:01.000Z',
    });
    const registration = gateway.registerSession(environmentPackage);

    const heartbeat = await gateway.recordHeartbeat(
      heartbeatRequest(`Bearer ${registration.token}`, lineage, 1, 'Codex worker is running.')
    );
    const artifact = await gateway.recordArtifactNotice({
      artifact: {
        mediaType: 'text/markdown',
        path: '/openkit/artifacts/report.md',
        title: 'Worker report',
      },
      authorization: `Bearer ${registration.token}`,
      lineage,
      sequence: 2,
    });
    const snapshot = gateway.getSessionSnapshot(environmentPackage.snapshotId);

    expect(heartbeat).toEqual({
      schemaVersion: 2,
      accepted: true,
      nextExpectedSequence: 2,
      diagnostics: [],
    });
    expect(snapshot?.heartbeat).toMatchObject({
      lastHeartbeatAt: '2026-06-16T00:00:01.000Z',
      status: 'running',
    });
    expect(artifact).toMatchObject({
      artifactId: expect.stringMatching(/^worker-artifact-/),
      title: 'Worker report',
    });
    expect(snapshot).toMatchObject({
      artifacts: [expect.objectContaining({ title: 'Worker report' })],
      heartbeat: expect.objectContaining({ status: 'running' }),
      packageSnapshotId: environmentPackage.snapshotId,
    });
    expect(gateway.getSessionSnapshotByLaunchId(lineage.launchId)).toMatchObject({
      launchId: lineage.launchId,
      heartbeat: expect.objectContaining({ status: 'running' }),
      packageSnapshotId: environmentPackage.snapshotId,
    });
    expect(JSON.stringify(snapshot)).not.toContain('token_control_1');
  });

  it('revokes a registered session and its sandbox token', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({
      createToken: () => 'token_control_revoke_1',
    });
    const registration = gateway.registerSession(environmentPackage);

    expect(gateway.unregisterSession(environmentPackage.snapshotId)).toBe(true);
    expect(gateway.getSessionSnapshot(environmentPackage.snapshotId)).toBeNull();
    await expect(
      gateway.recordHeartbeat(heartbeatRequest(`Bearer ${registration.token}`, lineage, 1))
    ).rejects.toThrow('missing a valid sandbox token');
    expect(gateway.unregisterSession(environmentPackage.snapshotId)).toBe(false);
  });

  it('invalidates the prior token when the same package snapshot is registered again', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const tokens = ['token_control_old_1', 'token_control_new_1'];
    const gateway = new WorkerControlGateway({
      createToken: () => tokens.shift() ?? 'unexpected_control_token',
    });
    const firstRegistration = gateway.registerSession(environmentPackage);
    const secondRegistration = gateway.registerSession(environmentPackage);

    await expect(
      gateway.recordHeartbeat(heartbeatRequest(`Bearer ${firstRegistration.token}`, lineage, 1))
    ).rejects.toThrow('missing a valid sandbox token');
    expect(
      await gateway.recordHeartbeat(
        heartbeatRequest(`Bearer ${secondRegistration.token}`, lineage, 1)
      )
    ).toEqual({
      schemaVersion: 2,
      accepted: true,
      nextExpectedSequence: 2,
      diagnostics: [],
    });
    expect(gateway.getSessionSnapshot(environmentPackage.snapshotId)).toMatchObject({
      packageSnapshotId: environmentPackage.snapshotId,
      heartbeat: { sequence: 1, status: 'running' },
    });
  });

  it('exposes no worker command queue; private Harness turn.interrupt is the only interrupt', async () => {
    const gateway = new WorkerControlGateway();
    const fixture = await createWorkerControlFixture();
    gateway.registerSession(fixture.environmentPackage);

    for (const retired of [
      'enqueueApprovalResult',
      'enqueueInterrupt',
      'pollCommands',
      'acknowledgeCommand',
    ]) {
      expect(gateway, retired).not.toHaveProperty(retired);
    }
    expect(gateway.getSessionSnapshot(fixture.environmentPackage.snapshotId)).not.toHaveProperty(
      'commands'
    );
  });

  it('accepts canonical event append records and exposes them in the session snapshot', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({
      createToken: () => 'token_control_1',
      now: () => '2026-06-16T00:00:01.000Z',
    });
    const registration = gateway.registerSession(environmentPackage);

    const response = await gateway.appendEvent({
      authorization: `Bearer ${registration.token}`,
      lineage,
      record: createEventRecord(lineage, 3),
    });
    const snapshot = gateway.getSessionSnapshot(environmentPackage.snapshotId);

    expect(response).toEqual({
      accepted: true,
      diagnostics: [],
      nextExpectedSequence: 4,
      schemaVersion: 2,
    });
    expect(snapshot?.events).toEqual([
      expect.objectContaining({
        event: expect.objectContaining({ type: 'item.delta' }),
        sequence: 3,
      }),
    ]);
  });

  it('records supply refresh acknowledgements in the session snapshot', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({
      createToken: () => 'token_control_1',
      now: () => '2026-06-16T00:00:01.000Z',
    });
    const registration = gateway.registerSession(environmentPackage);

    const ack = await gateway.recordSupplyRefreshAck({
      authorization: `Bearer ${registration.token}`,
      lineage,
      refreshId: 'refresh_1',
      sequence: 4,
      status: 'applied',
    });

    expect(ack).toMatchObject({
      acknowledgedAt: '2026-06-16T00:00:01.000Z',
      refreshId: 'refresh_1',
      sequence: 4,
      status: 'applied',
    });
    expect(gateway.getSessionSnapshot(environmentPackage.snapshotId)?.supplyRefreshAcks).toEqual([
      expect.objectContaining({ refreshId: 'refresh_1', status: 'applied' }),
    ]);
  });

  it('records capability summaries in the session snapshot', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({ createToken: () => 'token_control_1' });
    const registration = gateway.registerSession(environmentPackage);

    const response = await gateway.recordCapabilitySummary({
      authorization: `Bearer ${registration.token}`,
      lineage,
      summary: createCapabilitySummary(lineage, 5),
    });

    expect(response).toEqual({
      accepted: true,
      diagnostics: [],
      nextExpectedSequence: 6,
      schemaVersion: 2,
    });
    expect(gateway.getSessionSnapshot(environmentPackage.snapshotId)?.capabilitySummaries).toEqual([
      expect.objectContaining({
        capabilityCallId: testEntityId('cap', 'capability_1'),
        status: 'succeeded',
      }),
    ]);
  });

  it('does not project knowledge proposal summaries in the session snapshot', async () => {
    const { environmentPackage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({ createToken: () => 'token_control_1' });
    gateway.registerSession(environmentPackage);

    expect(gateway.getSessionSnapshot(environmentPackage.snapshotId)).not.toHaveProperty(
      'knowledgeProposalSummaries'
    );
  });

  it('deduplicates exact sequenced control operation retries', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({ createToken: () => 'token_control_1' });
    const registration = gateway.registerSession(environmentPackage);

    const authorization = `Bearer ${registration.token}`;

    await gateway.recordHeartbeat(heartbeatRequest(authorization, lineage, 1));
    await gateway.recordHeartbeat(heartbeatRequest(authorization, lineage, 1));
    await gateway.recordArtifactNotice({
      artifact: { path: '/openkit/artifacts/report.md', title: 'Worker report' },
      authorization,
      lineage,
      sequence: 2,
    });
    await gateway.recordArtifactNotice({
      artifact: { path: '/openkit/artifacts/report.md', title: 'Worker report' },
      authorization,
      lineage,
      sequence: 2,
    });
    await gateway.recordSupplyRefreshAck({
      authorization,
      lineage,
      refreshId: 'refresh_1',
      sequence: 3,
      status: 'applied',
    });
    await gateway.recordSupplyRefreshAck({
      authorization,
      lineage,
      refreshId: 'refresh_1',
      sequence: 3,
      status: 'applied',
    });
    await gateway.recordCapabilitySummary({
      authorization,
      lineage,
      summary: createCapabilitySummary(lineage, 4),
    });
    await gateway.recordCapabilitySummary({
      authorization,
      lineage,
      summary: createCapabilitySummary(lineage, 4),
    });
    const snapshot = gateway.getSessionSnapshot(environmentPackage.snapshotId);

    expect(snapshot?.heartbeat).toMatchObject({ sequence: 1, status: 'running' });
    expect(snapshot?.artifacts).toHaveLength(1);
    expect(snapshot?.supplyRefreshAcks).toHaveLength(1);
    expect(snapshot?.capabilitySummaries).toHaveLength(1);
  });

  it('retries attempt heartbeat acceptance before publishing its live projection', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const observations: string[] = [];
    let projectionAttempts = 0;
    let gateway!: WorkerControlGateway;

    gateway = new WorkerControlGateway({
      acceptedRecordRecorder: {
        record: () => {
          observations.push(
            gateway.getSessionSnapshot(environmentPackage.snapshotId)?.heartbeat
              ? 'record:published'
              : 'record:pending'
          );
        },
      },
      createToken: () => 'token_control_1',
      now: () => '2026-06-16T00:00:02.000Z',
      onHeartbeatAccepted: () => {
        projectionAttempts += 1;
        observations.push(
          gateway.getSessionSnapshot(environmentPackage.snapshotId)?.heartbeat
            ? 'hook:published'
            : 'hook:pending'
        );

        if (projectionAttempts === 1) {
          throw new Error('heartbeat projection unavailable');
        }
      },
    });
    const registration = registerAcceptedWorkerSession(
      gateway,
      environmentPackage,
      'lease-binding:heartbeat_projection'
    );
    const heartbeat = heartbeatRequest(`Bearer ${registration.token}`, lineage, 1);

    await expect(gateway.recordHeartbeat(heartbeat)).rejects.toThrow(
      'heartbeat projection unavailable'
    );
    expect(gateway.getSessionSnapshot(environmentPackage.snapshotId)?.heartbeat).toBeNull();
    expect(await gateway.recordHeartbeat(heartbeat)).toEqual({
      schemaVersion: 2,
      accepted: true,
      nextExpectedSequence: 2,
      diagnostics: [],
    });
    expect(observations).toEqual(['hook:pending', 'hook:pending']);
    expect(gateway.getSessionSnapshot(environmentPackage.snapshotId)?.heartbeat).toMatchObject({
      sequence: 1,
      status: 'running',
    });
  });

  it('rejects stale or conflicting sequenced control operations', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({ createToken: () => 'token_control_1' });
    const registration = gateway.registerSession(environmentPackage);
    const authorization = `Bearer ${registration.token}`;

    await gateway.recordSupplyRefreshAck({
      authorization,
      lineage,
      refreshId: 'refresh_1',
      sequence: 3,
      status: 'applied',
    });

    await expect(
      gateway.recordSupplyRefreshAck({
        authorization,
        lineage,
        refreshId: 'refresh_1',
        sequence: 3,
        status: 'rejected',
      })
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'worker_control_sequence_conflict',
        status: 409,
      }) as WorkerControlGatewayError
    );
    await expect(
      gateway.recordSupplyRefreshAck({
        authorization,
        lineage,
        refreshId: 'refresh_older',
        sequence: 2,
        status: 'applied',
      })
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'worker_control_sequence_stale',
        status: 409,
      }) as WorkerControlGatewayError
    );
  });

  it('deduplicates exact canonical event append retries', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({ createToken: () => 'token_control_1' });
    const registration = gateway.registerSession(environmentPackage);
    const record = createEventRecord(lineage, 3);

    await gateway.appendEvent({
      authorization: `Bearer ${registration.token}`,
      lineage,
      record,
    });
    const retry = await gateway.appendEvent({
      authorization: `Bearer ${registration.token}`,
      lineage,
      record,
    });

    expect(retry).toMatchObject({ accepted: true, nextExpectedSequence: 4 });
    expect(gateway.getSessionSnapshot(environmentPackage.snapshotId)?.events).toHaveLength(1);
  });

  it('retries canonical event persistence before publishing its snapshot', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const persistedRecords: unknown[] = [];
    let persistenceAttempts = 0;
    const gateway = new WorkerControlGateway({
      acceptedRecordRecorder: {
        record: (record) => {
          persistenceAttempts += 1;

          if (persistenceAttempts === 1) {
            throw new Error('event persistence unavailable');
          }

          persistedRecords.push(record);
        },
      },
      createToken: () => 'token_control_1',
    });
    const registration = gateway.registerSession(environmentPackage);
    const request = {
      authorization: `Bearer ${registration.token}`,
      lineage,
      record: createEventRecord(lineage, 3),
    };

    await expect(gateway.appendEvent(request)).rejects.toThrow('event persistence unavailable');
    expect(gateway.getSessionSnapshot(environmentPackage.snapshotId)?.events).toEqual([]);
    expect(await gateway.appendEvent(request)).toMatchObject({
      accepted: true,
      nextExpectedSequence: 4,
    });
    expect(persistenceAttempts).toBe(2);
    expect(persistedRecords).toEqual([
      expect.objectContaining({
        operation: 'event_append',
        record: request.record,
        recordKey: '3',
        sequence: 3,
      }),
    ]);
    expect(gateway.getSessionSnapshot(environmentPackage.snapshotId)?.events).toEqual([
      request.record,
    ]);
  });

  it('rejects stale or conflicting canonical event append sequences', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({ createToken: () => 'token_control_1' });
    const registration = gateway.registerSession(environmentPackage);

    await gateway.appendEvent({
      authorization: `Bearer ${registration.token}`,
      lineage,
      record: createEventRecord(lineage, 3),
    });

    await expect(
      gateway.appendEvent({
        authorization: `Bearer ${registration.token}`,
        lineage,
        record: createEventRecord(lineage, 3, 'different'),
      })
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'worker_control_sequence_conflict',
        status: 409,
      }) as WorkerControlGatewayError
    );
    await expect(
      gateway.appendEvent({
        authorization: `Bearer ${registration.token}`,
        lineage,
        record: createEventRecord(lineage, 2),
      })
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'worker_control_sequence_stale',
        status: 409,
      }) as WorkerControlGatewayError
    );
  });

  it('rejects canonical event records whose embedded lineage does not match the request', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({ createToken: () => 'token_control_1' });
    const registration = gateway.registerSession(environmentPackage);

    await expect(
      gateway.appendEvent({
        authorization: `Bearer ${registration.token}`,
        lineage,
        record: createEventRecord(
          { ...lineage, threadId: 'th_00000000-0000-78ce-b458-8347d12d1da2' },
          3
        ),
      })
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'worker_control_lineage_mismatch',
        status: 403,
      }) as WorkerControlGatewayError
    );
  });

  it('rejects missing tokens and mismatched worker lineage', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({ createToken: () => 'token_control_1' });
    const registration = gateway.registerSession(environmentPackage);

    await expect(
      gateway.recordHeartbeat(heartbeatRequest('Bearer wrong', lineage, 1))
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'worker_control_unauthorized',
        status: 401,
      }) as WorkerControlGatewayError
    );
    await expect(
      gateway.recordHeartbeat(
        heartbeatRequest(
          `Bearer ${registration.token}`,
          { ...lineage, threadId: 'th_00000000-0000-78ce-b458-8347d12d1da2' },
          1
        )
      )
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'worker_control_lineage_mismatch',
        status: 403,
      }) as WorkerControlGatewayError
    );
  });

  it('checks registered sandbox tokens against a durable lease binding resolver', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const resolvedBindings: Array<{ sandboxBindingRef: string; lineage: WorkerControlLineage }> =
      [];
    const gateway = new WorkerControlGateway({
      createToken: () => 'lease-binding:control_1',
      resolveTokenBinding: (input) => {
        resolvedBindings.push(input);

        return { status: 'accepted' };
      },
    });
    const registration = registerAcceptedWorkerSession(
      gateway,
      environmentPackage,
      'lease-binding:control_1'
    );

    await gateway.recordHeartbeat(heartbeatRequest(`Bearer ${registration.token}`, lineage, 1));

    expect(resolvedBindings).toEqual([
      {
        lineage,
        sandboxBindingRef: 'lease-binding:control_1',
        token: WORKER_CONTROL_TOKEN,
        tokenFamily: 'worker-control',
      },
    ]);
  });

  it('authenticates a package from its bearer token and server-owned lineage only', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const resolvedBindings: Array<{ sandboxBindingRef: string; lineage: WorkerControlLineage }> =
      [];
    const gateway = new WorkerControlGateway({
      createToken: () => 'lease-binding:inference_1',
      resolveTokenBinding: (input) => {
        resolvedBindings.push(input);

        return { status: 'accepted' };
      },
    });
    const registration = registerAcceptedWorkerSession(
      gateway,
      environmentPackage,
      'lease-binding:inference_1'
    );

    expect(await gateway.authenticatePackageToken(`Bearer ${registration.token}`)).toEqual(
      environmentPackage
    );
    expect(
      await gateway.authenticatePackageToken(`Bearer ${registration.workerCapabilityToken}`, {
        tokenFamily: 'capability',
      })
    ).toEqual(environmentPackage);
    await expect(
      gateway.authenticatePackageToken(`Bearer ${registration.workerInferenceToken}`, {
        tokenFamily: 'capability',
      })
    ).rejects.toThrowError(
      expect.objectContaining({ code: 'worker_control_unauthorized' }) as Error
    );
    expect(resolvedBindings).toEqual([
      {
        lineage,
        sandboxBindingRef: 'lease-binding:inference_1',
        token: WORKER_CONTROL_TOKEN,
        tokenFamily: 'worker-control',
      },
      {
        lineage,
        sandboxBindingRef: 'lease-binding:inference_1',
        token: WORKER_CAPABILITY_TOKEN,
        tokenFamily: 'capability',
      },
    ]);
  });

  it('hydrates token-only package authentication when a durable session is restored', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({
      resolveTokenBinding: () => ({ status: 'accepted' }),
    });

    gateway.restoreSession({
      environmentPackage,
      lineage,
      registeredAt: '2026-06-16T00:00:01.000Z',
      sandboxBindingRef: 'lease-binding:restored_inference_1',
      workerCapabilityTokenHash: hashWorkerRouteToken(WORKER_CAPABILITY_TOKEN),
      workerControlTokenHash: hashWorkerRouteToken(WORKER_CONTROL_TOKEN),
      workerInferenceTokenHash: hashWorkerRouteToken(WORKER_INFERENCE_TOKEN),
    });

    expect(await gateway.authenticatePackageToken(`Bearer ${WORKER_CONTROL_TOKEN}`)).toEqual(
      environmentPackage
    );
  });

  it('fails token-only package authentication without a live hydrated package', async () => {
    const { lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({
      resolveTokenBinding: () => ({ status: 'accepted' }),
    });

    gateway.restoreSession({
      lineage,
      registeredAt: '2026-06-16T00:00:01.000Z',
      sandboxBindingRef: 'lease-binding:restored_without_package_1',
      workerCapabilityTokenHash: hashWorkerRouteToken(WORKER_CAPABILITY_TOKEN),
      workerControlTokenHash: hashWorkerRouteToken(WORKER_CONTROL_TOKEN),
      workerInferenceTokenHash: hashWorkerRouteToken(WORKER_INFERENCE_TOKEN),
    });

    await expect(gateway.authenticatePackageToken('Bearer invalid')).rejects.toThrowError(
      expect.objectContaining({ code: 'worker_control_unauthorized', status: 401 }) as Error
    );
    await expect(
      gateway.authenticatePackageToken(`Bearer ${WORKER_CONTROL_TOKEN}`)
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'worker_control_package_unavailable',
        status: 409,
      }) as Error
    );
  });

  it('requires a durable scheduler lease for token-only package authentication', async () => {
    const { environmentPackage } = await createWorkerControlFixture();
    const gateways = [
      new WorkerControlGateway({ createToken: () => 'lease-binding:without_resolver' }),
      new WorkerControlGateway({
        createToken: () => 'manual_process_token',
        resolveTokenBinding: () => ({ status: 'accepted' }),
      }),
    ];

    for (const gateway of gateways) {
      const registration = gateway.registerSession(environmentPackage);

      await expect(
        gateway.authenticatePackageToken(`Bearer ${registration.token}`)
      ).rejects.toThrowError(
        expect.objectContaining({
          code: 'worker_control_lease_binding_required',
          status: 403,
        }) as WorkerControlGatewayError
      );
    }
  });

  it('rejects a restored package whose lineage differs from the token session', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway();

    expect(() =>
      gateway.restoreSession({
        environmentPackage,
        lineage: { ...lineage, requestId: 'req_other' },
        registeredAt: '2026-06-16T00:00:01.000Z',
        sandboxBindingRef: 'lease-binding:restore_mismatch_1',
        workerCapabilityTokenHash: hashWorkerRouteToken(WORKER_CAPABILITY_TOKEN),
        workerControlTokenHash: hashWorkerRouteToken(WORKER_CONTROL_TOKEN),
        workerInferenceTokenHash: hashWorkerRouteToken(WORKER_INFERENCE_TOKEN),
      })
    ).toThrowError(
      expect.objectContaining({
        code: 'worker_control_package_restore_mismatch',
        status: 409,
      }) as WorkerControlGatewayError
    );
  });

  it('rejects registered sandbox tokens when the durable lease binding is not live', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const gateway = new WorkerControlGateway({
      createToken: () => 'lease-binding:control_1',
      resolveTokenBinding: () => ({ status: 'rejected', reason: 'lease-not-live' }),
    });
    const registration = registerAcceptedWorkerSession(
      gateway,
      environmentPackage,
      'lease-binding:control_1'
    );

    await expect(
      gateway.recordHeartbeat(heartbeatRequest(`Bearer ${registration.token}`, lineage, 1))
    ).rejects.toThrowError(
      expect.objectContaining({
        code: 'worker_control_lease_not_live',
        status: 403,
      }) as WorkerControlGatewayError
    );
  });

  it('passes owner-independent lineage to final-status lifecycle hooks', async () => {
    const { environmentPackage, lineage } = await createWorkerControlFixture();
    const acceptedInputs: unknown[] = [];
    const committedInputs: unknown[] = [];
    const gateway = new WorkerControlGateway({
      createToken: () => 'lease-binding:final_status_1',
      onFinalStatusAccepted: (input) => acceptedInputs.push(input),
      onFinalStatusCommitted: (input) => committedInputs.push(input),
      resolveFinalStatusTokenBinding: () => ({ replayOnly: false, status: 'accepted' }),
    });
    const registration = registerAcceptedWorkerSession(
      gateway,
      environmentPackage,
      'lease-binding:final_status_1'
    );

    await gateway.recordFinalStatus({
      authorization: `Bearer ${registration.token}`,
      lineage,
      sequence: 7,
      status: 'completed',
      stopReason: 'completed',
    });

    const expectedInput = {
      eventType: 'turn.completed',
      lineage,
      sandboxBindingRef: 'lease-binding:final_status_1',
    };
    expect(acceptedInputs).toEqual([expectedInput]);
    expect(committedInputs).toEqual([expectedInput]);
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
