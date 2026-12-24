// openkit-test-platform: posix

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import {
  type ClientHttp2Session,
  connect as connectHttp2,
  type IncomingHttpHeaders,
} from 'node:http2';
import { connect as connectTcp, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type {
  AdministratorCleanupReadResponse,
  CapabilityUsageResponse,
  CreateMcpConfigResponse,
  GetWorkspaceCatalogResponse,
  ListWorkspaceAuditEventsResponse,
  ListWorkspacePermissionDecisionsResponse,
  RuntimeConfigFileReadResponse,
  WorkerEnvironmentAccepted,
  WorkerEnvironmentPreparationView,
} from '@openkit/app-api-schemas';
import {
  ListHumanAttentionResponseSchema,
  NanoHostRuntimeTargetStatusResponseSchema,
  StartTaskModeResponseSchema,
  SubmitAdministrationConversationResponseSchema,
} from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import {
  DeploymentIdSchema,
  ItemIdSchema,
  ThreadSchema,
  TurnReadProjectionSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  type HostDesiredObject,
  type HostDesiredSet,
  type HostObjectStatus,
  NANOHOST_OBJECT_BYTE_PATHS,
  NANOHOST_OBJECT_EXCHANGE_PATH,
} from '@openkit/worker-protocol';
import { describe, it, onTestFailed, onTestFinished } from 'vitest';
import { createMcpHttpStub, type McpHttpStub } from '../src/test-support/mcp-http-stub.js';
import { fetchWhenCaptureAllows } from './_lib/capture-fence.js';
import {
  bootstrapServerOwner,
  type NanoCoreHarness,
  startNanoCoreHarness,
} from './_lib/harness.js';

const smokeRequestId = '0190f4c8-0000-7000-8000-000000000601';
const integrationHeader = 'x-openkit-integration-binding';
const artifactBytes = Buffer.from('L3 native artifact bytes');
const smokeImageDigest = `sha256:${'a'.repeat(64)}`;
const smokeImageDefaults = {
  defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
  values: {},
};
const runtimeImage = {
  kind: 'reference',
  pullPolicy: 'if-not-present',
  ref: 'openkit/worker-codex:dev',
};
// The fixture image and shim report the running Core build, read once from public Diagnostics.
let workerReleaseIdentity: unknown = null;
const transportRevision = 5;
const TEST_CREATE_RECEIPT_STORE_ID = 'b'.repeat(64);

/** The Host reports its own observed census; a reconnect supplies its next sequence. */
function testNanoHostReadiness(
  physicalEpoch: string,
  hostSequence: number,
  receiptStoreId: string,
  inventory: {
    readonly liveSandboxes: readonly string[];
    readonly liveMounts: readonly string[];
  } = {
    liveSandboxes: [],
    liveMounts: [],
  }
) {
  return {
    physicalEpoch,
    receiptStoreId,
    predecessorFenced: true,
    ready: true,
    freshEmpty: inventory.liveSandboxes.length === 0 && inventory.liveMounts.length === 0,
    hostSequence,
    ...inventory,
  };
}

/** The compact Create result a Host reports after it opens a Sandbox. */
function stockCreateReceipt(command: Readonly<Record<string, unknown>>, _physicalEpoch: string) {
  const storage = command.storage as {
    readonly targets: readonly { readonly target: string; readonly volumeRef: string }[];
  };
  const observed = {
    sandboxId: command.sandboxId,
    state: 'created',
    storage: {
      ...storage,
      targets: storage.targets
        .map((target) => ({ ...target, initialized: true }))
        .sort((left, right) => (left.target < right.target ? -1 : 1)),
    },
  };
  const outcomeDigest = `sha256:${sha256CanonicalJson(observed)}`;
  return {
    live: { state: 'created', outcomeDigest } as const,
  };
}

interface PublicApp {
  baseUrl: string;
  administratorToken: string;
  ownerCookie: string;
}

interface LifecycleStageLog {
  record(stage: string): void;
  describe(): string;
}

/** Aggregates only fixed stage names and their counts; request bytes, secrets and paths are never retained. */
function createLifecycleStageLog(): LifecycleStageLog {
  const counts = new Map<string, number>();
  let last = 'none';
  return {
    record(stage) {
      if (!/^[a-z][a-z0-9.-]{1,79}$/.test(stage)) return;
      last = stage;
      if (!counts.has(stage) && counts.size >= 64) return;
      counts.set(stage, (counts.get(stage) ?? 0) + 1);
    },
    describe() {
      return describeLifecycleStageCounts(last, counts);
    },
  };
}

let activeLifecycleStageLog: LifecycleStageLog | undefined;

function recordLifecycleStage(stage: string): void {
  activeLifecycleStageLog?.record(stage);
}

function lifecycleStageFailure(error: unknown, stages: LifecycleStageLog): Error {
  const suffix = `Lifecycle stages: ${stages.describe()}.`;
  if (error instanceof Error) {
    if (!error.message.includes('Lifecycle stages:')) {
      try {
        error.message += `\n${suffix}`;
      } catch {
        return new Error(`${error.message}\n${suffix}`, { cause: error });
      }
    }
    return error;
  }
  return new Error(`${String(error)}\n${suffix}`);
}

function describeLifecycleStageCounts(last: string, counts: ReadonlyMap<string, number>): string {
  const counted = [...counts.entries()].map(([stage, count]) => `${stage}:${count}`).join(', ');
  return `last=${last}; counts=${counted || 'none'}`;
}

interface LifecycleCaseResources {
  dataRoot?: string;
  fixtureRoot?: string;
  h2?: ClientHttp2Session;
  harness?: NanoCoreHarness;
  provider?: Awaited<ReturnType<typeof startInferenceProvider>>;
  upstream?: McpHttpStub;
  cleaned: boolean;
  bodySettled: boolean;
}

/** Best-effort, exactly-once case cleanup shared by normal settlement and Vitest's timeout hook. */
async function cleanupLifecycleCaseResources(
  resources: LifecycleCaseResources,
  force = false
): Promise<void> {
  if (resources.cleaned) return;
  resources.cleaned = true;
  resources.h2?.destroy();
  if (resources.harness)
    await (force ? resources.harness.kill() : resources.harness.stop()).catch(() => {});
  await resources.provider?.close().catch(() => {});
  await resources.upstream?.close();
  if (resources.fixtureRoot)
    await rm(resources.fixtureRoot, { force: true, recursive: true }).catch(() => {});
  if (resources.dataRoot)
    await rm(resources.dataRoot, { force: true, recursive: true }).catch(() => {});
}

interface Http2Response {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  bodyBytes: Buffer;
}

/** Existing host-effect wire fields used by the relocated protocol peer, not retained Core records. */
interface EffectCommand {
  requestId: string;
  operation: string;
  operationId: string;
  harnessInstanceId: string;
  sequence: number;
  imageReference: string;
  imageDigest: string;
  sandboxId: string;
  incarnationId: string;
  sandboxBindingRef: string;
  sandboxIntegrationBindingRef: string;
  mode: 'baseline' | 'capture';
  relativePath: string;
  presence: string;
  slot: string;
  storageRef: string;
  attachmentGeneration: number;
  storage: {
    storageRef: string;
    attachmentGeneration: number;
    scopeDigest: string;
    layoutDigest: string;
    targets: Array<{ target: string; volumeRef: string; initialized?: boolean }>;
    [key: string]: unknown;
  };
  body: {
    launchId: string;
    workspaceId: string;
    threadId: string;
    turnId: string;
    maxActiveTurns: number;
    contextPackageId: string;
    capabilityToken: string;
    workerControlToken: string;
    inferenceToken: string;
    packageSnapshotId: string;
    aepRef: string;
    contextRef: string;
    resume?: { locator: string; digest: string } | null;
  };
}
interface ContextManifest {
  contextPackageId: string;
  workspaceId: string;
  threadId: string;
  turnId: string;
  fileInventory: Array<{ path: string }>;
}

/**
 * Relocates the former deep L5 Task/MCP proof to L3 through built-process public owners.
 * The NanoHost/Worker peer supplies external protocol effects; it is not a native Worker runtime.
 */
async function runPublicWorkerMcpLifecycle() {
  const stages = createLifecycleStageLog();
  const resources: LifecycleCaseResources = {
    bodySettled: false,
    cleaned: false,
  };
  activeLifecycleStageLog = stages;
  onTestFailed(({ task }) => {
    const suffix = `Lifecycle stages: ${stages.describe()}.`;
    const errors = task.result?.errors ?? [];
    for (const error of errors) {
      if (!error.message.includes('Lifecycle stages:')) {
        try {
          error.message += `\n${suffix}`;
        } catch {
          // Some assertion errors keep message as a getter.
        }
      }
    }
    if (errors.length === 0) console.error(suffix);
  });
  onTestFinished(async () => {
    await cleanupLifecycleCaseResources(resources, !resources.bodySettled);
  });
  try {
    await runPublicWorkerMcpLifecycleBody(resources);
  } catch (error) {
    throw lifecycleStageFailure(error, stages);
  } finally {
    activeLifecycleStageLog = undefined;
  }
}

async function runPublicWorkerMcpLifecycleBody(resources: LifecycleCaseResources) {
  const nanoHostPort = await findOpenPort();
  const dataRoot = await mkdtemp(join(tmpdir(), 'openkit-public-worker-mcp-'));
  resources.dataRoot = dataRoot;
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'openkit-public-worker-mcp-fixture-'));
  resources.fixtureRoot = fixtureRoot;
  const callLog: string[] = [];
  let harness: NanoCoreHarness | undefined;
  let provider: Awaited<ReturnType<typeof startInferenceProvider>> | undefined;
  let h2: ClientHttp2Session | undefined;
  try {
    const upstream = await createMcpHttpStub({
      echoStructured: true,
      onCall: (message) => callLog.push(message),
    });
    resources.upstream = upstream;
    // The existing administration owner creates its private Thread before any model is configured.
    harness = resources.harness = await startNanoCoreHarness({
      coreMode: 'server',
      dataRoot,
      useSimulator: false,
    });
    recordLifecycleStage('server.start');
    const owner = await bootstrapServerOwner(harness);
    const administratorToken = requireString(owner.token, 'Bootstrap administrator access');
    const ownerCookie = await owner.signIn();
    recordLifecycleStage('server.bootstrap');
    const initialApp: PublicApp = { baseUrl: harness.baseUrl, administratorToken, ownerCookie };
    await publicOperation(initialApp, 'token.set-delegation', {
      tokenId: owner.tokenId,
      enabled: true,
    });
    const administration = SubmitAdministrationConversationResponseSchema.parse(
      await publicOperation(initialApp, 'administration.conversation-submit', {
        input: 'Prepare this isolated Worker environment.',
        requestId: randomUUID(),
      })
    );
    const administrationThreadId = requireString(
      administration.turn?.threadId,
      'Administration Thread'
    );
    await harness.stop();
    provider = resources.provider = await startInferenceProvider();
    await writeFixtureConfiguration(dataRoot, fixtureRoot, nanoHostPort, provider.origin);
    let appPort = await findOpenPort();
    while (appPort === nanoHostPort) appPort = await findOpenPort();
    harness = resources.harness = await startNanoCoreHarness({
      coreMode: 'server',
      dataRoot,
      env: {
        NODE_OPTIONS: `--import=${new URL('./_lib/hold-worker-control-ack.mjs', import.meta.url).href}`,
        OPENKIT_E2E_ACK_MARKERS: fixtureRoot,
      },
      port: appPort,
      useSimulator: false,
    });
    recordLifecycleStage('server.start');
    const app: PublicApp = { baseUrl: harness.baseUrl, administratorToken, ownerCookie };
    const validated = await publicOperation<{ valid: boolean; diagnostics: unknown[] }>(
      app,
      'runtime.validate',
      { files: [], mode: 'safe' }
    );
    assert.equal(validated.valid, true);
    assert.deepEqual(validated.diagnostics, []);
    const files = await publicOperation<{ files: Array<{ id: string; kind: string }> }>(
      app,
      'runtime.file-list',
      {}
    );
    assert.equal(
      files.files.filter((file) => file.id === 'providers/agent-openrouter.provider.jsonc').length,
      1
    );
    const { workspaceId, threadId } = await createPublicWorkerThread(
      app,
      upstream.url,
      'Public Worker MCP lifecycle'
    );
    await publicOperation(
      app,
      'nanohost.enroll',
      {
        targetSlot: 'A',
        expiresAt: '2999-01-01T00:00:00.000Z',
      },
      201
    );
    // Read only this fixture's authorized safe-sink delivery, never a user's credential store.
    const nanoHostSecret = (await readFile(join(fixtureRoot, 'transport-a.token'), 'utf8')).trim();
    const firstPeer = await connectWorkerPeer({
      port: nanoHostPort,
      secret: nanoHostSecret,
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
    });
    h2 = resources.h2 = firstPeer.h2;
    ({ build: workerReleaseIdentity } = await publicOperation<{ build: unknown }>(
      app,
      'diagnostics.app',
      {}
    ));
    await prepareAndActivateEnvironment(app, h2, administrationThreadId);
    const firstTurn = await runPublicWorkerMcpTurn({
      app,
      h2,
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
      workspaceId,
      threadId,
      requestId: smokeRequestId,
      callLog,
      expectedMcpCalls: 1,
      delayedAck: {
        beforeToolOutput: provider.beforeToolOutput,
        wait: (sequence) => waitForHeldWorkerAcknowledgement(fixtureRoot, sequence),
      },
      reusableHandle: true,
    });
    assert.ok(firstTurn.artifactId, 'The first Turn must submit a Work Artifact.');
    const sibling = await createPublicWorkerThread(app, upstream.url, 'Public Worker MCP sibling');
    const siblingTurn = await runPublicWorkerMcpTurn({
      app,
      h2,
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
      ...sibling,
      requestId: randomUUID(),
      callLog,
      expectedMcpCalls: 2,
      retiringSandbox: {
        sandboxId: firstTurn.sandboxId,
        incarnationId: firstTurn.incarnationId,
        storage: firstTurn.storage,
        sandboxBindingRef: firstTurn.sandboxBindingRef,
        integrationBindingRef: firstTurn.integrationBindingRef,
      },
      reusableHandle: true,
    });
    assert.notEqual(firstTurn.turnId, siblingTurn.turnId);
    assert.equal(existsSync(dataRoot), true);
    const previousTarget = NanoHostRuntimeTargetStatusResponseSchema.parse(
      await publicOperation(app, 'nanohost.runtime-target', {})
    );
    assert.equal(previousTarget.ready, true);
    await stopWorkerPeer(harness, firstPeer.closed);
    assert.equal(
      upstream.observed.filter((value) => value.includes('|DELETE|')).length,
      upstream.observed.filter((value) => value.endsWith('|initialize')).length
    );
    await assertPortClosed(nanoHostPort);

    harness = resources.harness = await startNanoCoreHarness({
      coreMode: 'server',
      dataRoot,
      env: {
        NODE_OPTIONS: `--import=${new URL('./_lib/hold-worker-control-ack.mjs', import.meta.url).href}`,
        OPENKIT_E2E_ACK_MARKERS: fixtureRoot,
        OPENKIT_E2E_ACK_CASE: 'restart-admit',
      },
      port: appPort,
      useSimulator: false,
    });
    recordLifecycleStage('server.start');
    const secondPeer = await connectWorkerPeer({
      port: nanoHostPort,
      secret: nanoHostSecret,
      physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
      async pollDuringAdmission() {
        await waitForHeldWorkerAcknowledgement(fixtureRoot, 'restart-admit');
        const [samples, credentials, enrollment, diagnostics] = await Promise.all([
          Promise.all(
            Array.from({ length: 3 }, () => publicOperation(app, 'nanohost.runtime-target', {}))
          ),
          publicOperation<{ items: Array<{ kind: string }> }>(app, 'credential.list', {}),
          publicOperation<{ code: string }>(
            app,
            'nanohost.enroll',
            { targetSlot: 'B', expiresAt: '2999-01-01T00:00:00.000Z' },
            409
          ),
          publicOperation<{ readiness: { executionHost: { state: string } } }>(
            app,
            'diagnostics.app',
            {}
          ),
        ]);
        assert.ok(credentials.items.some(({ kind }) => kind === 'nanohost-transport'));
        assert.equal(enrollment.code, 'nanohost_already_enrolled');
        assert.equal(diagnostics.readiness.executionHost.state, 'not-ready');
        for (const sample of samples) {
          const target = NanoHostRuntimeTargetStatusResponseSchema.parse(sample);
          assert.equal(target.connectionGeneration, previousTarget.connectionGeneration + 1);
          assert.equal(target.ready, false);
          // Online Host retains its prior physical Epoch pending post-restart reattachment (docs/core/lifecycle-contract.json:64,411).
          assert.equal(target.physicalEpoch, previousTarget.physicalEpoch);
          assert.equal(target.freshEmpty, false);
        }
      },
    });
    h2 = resources.h2 = secondPeer.h2;
    assert.ok(firstTurn.nativeHandleDigest, 'The first Turn must record a ready handle digest.');
    assert.ok(
      siblingTurn.nativeHandleDigest,
      'The sibling Turn must record a ready handle digest.'
    );
    assert.notEqual(
      siblingTurn.launchId,
      firstTurn.launchId,
      'Sibling and original Turns must have distinct launch identities.'
    );
    const siblingDigest = siblingTurn.nativeHandleDigest;
    const expectedResume = {
      locator: firstTurn.launchId,
      digest: firstTurn.nativeHandleDigest,
    };
    // Negative check: substituting only the sibling launchId fails even when digests coincide.
    assert.throws(() =>
      resolveModeledResumeDigest(
        { locator: siblingTurn.launchId, digest: siblingDigest },
        expectedResume
      )
    );
    assert.throws(() => resolveModeledResumeDigest(null, expectedResume));
    const secondTurn = await runPublicWorkerMcpTurn({
      app: { baseUrl: harness.baseUrl, administratorToken, ownerCookie },
      h2,
      physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
      workspaceId,
      threadId,
      requestId: randomUUID(),
      callLog,
      expectedMcpCalls: 3,
      priorArtifact: { artifactId: firstTurn.artifactId, turnId: firstTurn.turnId },
      expectedResume,
      startupPredecessor: {
        incarnationId: siblingTurn.incarnationId,
        storage: siblingTurn.storage,
      },
    });
    assert.notEqual(firstTurn.turnId, secondTurn.turnId);
    assert.deepEqual(provider.calls, ['tool', 'answer', 'tool', 'answer', 'tool', 'answer']);
    await stopWorkerPeer(harness, secondPeer.closed);
    assert.equal(
      upstream.observed.filter((value) => value.includes('|DELETE|')).length,
      upstream.observed.filter((value) => value.endsWith('|initialize')).length
    );
    await assertPortClosed(nanoHostPort);
  } finally {
    await cleanupLifecycleCaseResources(resources);
    resources.bodySettled = true;
  }
}

/** Creates one public Workspace, Thread and governed MCP declaration. */
async function createPublicWorkerThread(app: PublicApp, endpoint: string, name: string) {
  const workspace = await publicOperation<{ id: string }>(
    app,
    'workspace.create',
    { name, requestId: randomUUID() },
    201
  );
  const workspaceId = workspace.id;
  const thread = ThreadSchema.parse(
    await publicOperation(app, 'thread.create', {
      workspaceId,
      name: 'Public Task MCP',
      visibility: 'workspace',
      requestId: randomUUID(),
    })
  );
  assert.equal(thread.visibility, 'workspace');
  const threadId = thread.id;
  const catalog = await publicOperation<GetWorkspaceCatalogResponse>(app, 'catalog.read', {
    workspaceId,
  });
  const created = await publicOperation<CreateMcpConfigResponse>(
    app,
    'catalog.mcp-create',
    {
      workspaceId,
      id: 'echo',
      displayName: 'Echo fixture',
      allowedTools: ['echo'],
      declaration: { kind: 'http', endpoint },
      expectedRevision: catalog.revision,
      requestId: randomUUID(),
    },
    201
  );
  assert.equal(created.entry.currentVersionDigest, created.versionDigest);
  await publicOperation(app, 'catalog.mcp-binding', {
    workspaceId,
    mcpId: created.entry.id,
    allowedTools: ['echo'],
    enabled: true,
    schemaPolicy: 'tracking',
    timeoutMs: 10_000,
    credentialBindings: [],
    bindingRevision: created.entry.bindingRevision,
    expectedRevision: created.revision,
    requestId: randomUUID(),
  });
  return { workspaceId, threadId };
}

/** Authenticates the fixture peer against the currently serving Core and reports its own Epoch. */
async function connectWorkerPeer(input: {
  port: number;
  secret: string;
  physicalEpoch: string;
  pollDuringAdmission?: () => Promise<void>;
}) {
  const h2 = connectHttp2(`http://127.0.0.1:${input.port}`);
  const h2Closed = new Promise<void>((resolveClose) => h2.once('close', resolveClose));
  try {
    await waitForH2Connect(h2);
    const admitting = requestHttp2(h2, 'POST', '/api/nanohost/transport/session/admit', '{}', {
      authorization: `Bearer ${input.secret}`,
      'content-type': 'application/json',
      'x-openkit-nanohost-transport-revision': String(transportRevision),
    });
    void admitting.catch(() => undefined);
    await input.pollDuringAdmission?.();
    const admission = await admitting;
    assert.equal(admission.status, 200, responseFailure('NanoHost admission', admission));
    assert.equal(
      admission.headers['x-openkit-nanohost-transport-revision'],
      String(transportRevision)
    );
    assert.deepEqual(pickJson(admission, ['mayCarryWork', 'role']), {
      mayCarryWork: true,
      role: 'authoritative',
    });
    const { connectionGeneration } = pickJson(admission, ['connectionGeneration']);
    assert.equal(typeof connectionGeneration, 'number');
    const readiness = await requestHttp2(
      h2,
      'POST',
      '/api/nanohost/transport/session/readiness',
      JSON.stringify(
        testNanoHostReadiness(
          input.physicalEpoch,
          Number(connectionGeneration),
          TEST_CREATE_RECEIPT_STORE_ID
        )
      ),
      { 'content-type': 'application/json' }
    );
    assert.equal(readiness.status, 204, responseFailure('NanoHost readiness', readiness));
    peerExchanges.set(h2, {
      physicalEpoch: input.physicalEpoch,
      connectionGeneration: Number(connectionGeneration),
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      seq: 0,
      appliedRevision: 0,
      desired: [],
      statuses: new Map(),
      deliveredOps: new Set(),
      requestToObject: new Map(),
      sandboxCreateFacts: new Map(),
    });
    return { h2, closed: h2Closed };
  } catch (error) {
    h2.destroy();
    throw error;
  }
}

/** Joins the actual Core shutdown and transport close before a new process opens the same root. */
async function stopWorkerPeer(harness: NanoCoreHarness, closed: Promise<void>): Promise<void> {
  await harness.stop();
  await Promise.race([
    closed,
    sleep(5_000).then(() => {
      throw new Error('NanoHost HTTP/2 connection did not close with NanoCore.');
    }),
  ]);
}

/** NanoHost stopped_writer_projection reports the attachment from the original Create. */
function detachedWriter(storage: EffectCommand['storage']) {
  return {
    state: 'detached',
    storageRef: storage.storageRef,
    scopeDigest: storage.scopeDigest,
    attachmentGeneration: storage.attachmentGeneration,
  };
}

/** A-SBX-42 keeps the original writer held until inspection of that exact generation. */
async function settleDetachedStorage(
  h2: ClientHttp2Session,
  command: EffectCommand,
  storage: EffectCommand['storage']
) {
  assert.equal(command.storageRef, storage.storageRef);
  assert.equal(command.attachmentGeneration, storage.attachmentGeneration);
  await settleJsonEffect(h2, 'storage.inspect', {
    requestId: command.requestId,
    storageRef: storage.storageRef,
    state: 'available',
    attachment: null,
    scopeDigest: storage.scopeDigest,
    layoutDigest: storage.layoutDigest,
    capacity: { availableBytes: 1024, totalBytes: 2048 },
    targets: storage.targets.map(({ target, volumeRef }) => ({
      target,
      volumeRef,
      initialized: true,
    })),
  });
}

/** Service the readback inside the existing Stop deadline. */
async function pollDetachedStorage(h2: ClientHttp2Session, storage: EffectCommand['storage']) {
  const inspecting = await pollEffect(h2, 'storage.inspect');
  if (inspecting.status === 200) {
    const command = parseJson(inspecting, 'retirement storage.inspect command');
    await settleDetachedStorage(h2, command, storage);
    return true;
  }
  assert.equal(
    inspecting.status,
    204,
    responseFailure('retirement storage.inspect poll', inspecting)
  );
  return false;
}

/** Drives one real Turn to release using the already-authenticated fixture peer. */
/** Resolves a modeled Harness session.open resume proof the way packages/worker-shim/src/harness.ts does. */
function resolveModeledResumeDigest(
  resume: EffectCommand['body']['resume'],
  expected: { locator: string; digest: string } | undefined
): string | null {
  if (!expected) {
    assert.equal(
      resume ?? null,
      null,
      'Fresh session.open must not carry an unexpected resume request.'
    );
    return null;
  }
  assert.ok(
    resume && typeof resume.locator === 'string' && typeof resume.digest === 'string',
    'Expected resumed session.open to carry both locator and digest.'
  );
  assert.equal(
    resume.locator,
    expected.locator,
    'Resumed session.open must name the exact predecessor launchId for this Thread.'
  );
  assert.equal(
    resume.digest,
    expected.digest,
    'Resumed session.open must carry the exact recorded native handle digest.'
  );
  return resume.digest;
}

async function runPublicWorkerMcpTurn(input: {
  app: PublicApp;
  h2: ClientHttp2Session;
  physicalEpoch: string;
  workspaceId: string;
  threadId: string;
  requestId: string;
  callLog: string[];
  expectedMcpCalls: number;
  delayedAck?: {
    beforeToolOutput(callback: () => Promise<void>): void;
    wait(sequence: number): Promise<void>;
  };
  priorArtifact?: { artifactId: string; turnId: string };
  retiringSandbox?: {
    sandboxId: string;
    incarnationId: string;
    storage: EffectCommand['storage'];
    sandboxBindingRef: string;
    integrationBindingRef: string;
  };
  reusableHandle?: boolean;
  expectedResume?: { locator: string; digest: string };
  startupPredecessor?: { incarnationId: string; storage: EffectCommand['storage'] };
}) {
  const { app, h2, workspaceId, threadId, requestId, callLog, expectedMcpCalls } = input;
  let taskFailure: unknown = null;
  const taskInput = {
    workspaceId,
    threadId,
    input: 'Implement the MCP verification by calling the echo tool.',
    requestId,
  };
  const taskPromise = fetchWhenCaptureAllows(`${app.baseUrl}/api/app/operations/task.start`, {
    body: JSON.stringify(taskInput),
    headers: {
      authorization: `Bearer ${app.administratorToken}`,
      'content-type': 'application/json',
      'x-openkit-request-id': requestId,
    },
    method: 'POST',
  });
  void taskPromise.then(
    async (response) => {
      recordLifecycleStage('operation.task.start');
      if (response.status !== 202) {
        taskFailure = await publicOperationFailure('task.start', response.clone());
      }
    },
    (error) => {
      taskFailure = error;
    }
  );

  if (input.retiringSandbox) {
    const retiring = input.retiringSandbox;
    let bridgeClosed = false;
    let sandboxDeleted = false;
    let storageInspected = false;
    const retireDeadline = Date.now() + 30_000;
    while (!storageInspected && Date.now() < retireDeadline) {
      throwIfFailed(taskFailure);
      if (sandboxDeleted) {
        storageInspected = await pollDetachedStorage(h2, retiring.storage);
        if (!storageInspected) await sleep(10);
        continue;
      }
      const collection = await pollEffect(h2, 'workspace.collect');
      if (collection.status === 200) {
        await settleEmptyWorkspaceCollection(h2, collection);
        continue;
      }
      assert.equal(
        collection.status,
        204,
        responseFailure('retire workspace.collect poll', collection)
      );
      // The exact member close in the predecessor closeout already disposed the retiring
      // member and removed its handle: retirement dispatches no second session.close for
      // a disposed member, so the Harness poll stays empty throughout the teardown.
      const nextHarness = await pollHarness(
        h2,
        retiring.integrationBindingRef,
        retiring.sandboxBindingRef
      );
      assert.equal(nextHarness.status, 204, responseFailure('retire Harness poll', nextHarness));
      if (!bridgeClosed) {
        const closing = await pollEffect(h2, 'bridge.close');
        if (closing.status === 200) {
          const command = parseJson(closing, 'retire bridge.close command');
          assert.equal(command.sandboxId, retiring.sandboxId);
          await settleJsonEffect(h2, 'bridge.close', {
            requestId: command.requestId,
            sandboxId: command.sandboxId,
            state: 'closed',
          });
          bridgeClosed = true;
          continue;
        }
        assert.equal(closing.status, 204, responseFailure('retire bridge.close poll', closing));
      } else {
        const deleting = await pollEffect(h2, 'sandbox.delete');
        if (deleting.status === 200) {
          const command = parseJson(deleting, 'retire sandbox.delete command');
          assert.equal(command.sandboxId, retiring.sandboxId);
          assert.equal(command.incarnationId, retiring.incarnationId);
          await settleJsonEffect(h2, 'sandbox.delete', {
            writerObservation: detachedWriter(retiring.storage),
            requestId: command.requestId,
            sandboxId: command.sandboxId,
            state: 'deleted',
            proofKind: 'exact',
            incarnationId: command.incarnationId,
            originPhysicalEpoch: input.physicalEpoch,
            observingPhysicalEpoch: input.physicalEpoch,
          });
          sandboxDeleted = true;
          continue;
        }
        assert.equal(deleting.status, 204, responseFailure('retire sandbox.delete poll', deleting));
      }
      await sleep(10);
    }
    // A Turn end neither ends nor holds a Sandbox. Answer close and delete if Core still
    // dispatches them, and do not require either.
  }
  if (input.startupPredecessor) {
    // R0-P7/P11: the ready successor proves physical absence without a historical Delete.
    const { command } = await waitForEffect(h2, 'storage.inspect', () => taskFailure);
    await settleDetachedStorage(h2, command, input.startupPredecessor.storage);
  }
  const inspection = await answerImageAcquiresUntilInspect(h2, () => taskFailure, true);
  await settleJsonEffect(h2, 'image.inspect', {
    requestId: inspection.command.requestId,
    digest: inspection.command.imageDigest,
    environmentDefaults: smokeImageDefaults,
    platform: { architecture: 'arm64', os: 'linux' },
    releaseIdentity: workerReleaseIdentity,
    storageLayout: {
      family: 'openkit-worker',
      gid: 1000,
      uid: 1000,
      version: '1',
      targets: [{ target: '/workspace' }, { target: '/openkit/threads' }],
      workingDirectory: '/workspace',
    },
  });
  const sandbox = await waitForEffect(h2, 'sandbox.create', () => taskFailure);
  const sandboxId = requireString(sandbox.command.sandboxId, 'Sandbox id');
  const incarnationId = requireString(sandbox.command.incarnationId, 'Sandbox incarnation');
  if (input.startupPredecessor) {
    assert.notEqual(incarnationId, input.startupPredecessor.incarnationId);
  }
  await settleJsonEffect(h2, 'sandbox.create', {
    requestId: sandbox.command.requestId,
    ...stockCreateReceipt({ ...sandbox.command }, input.physicalEpoch).live,
  });

  const bridge = await waitForEffect(h2, 'bridge.open', () => taskFailure);
  const integrationBindingRef = requireString(
    bridge.command.sandboxIntegrationBindingRef,
    'Sandbox Integration binding'
  );
  const sandboxBindingRef = requireString(bridge.command.sandboxBindingRef, 'Sandbox binding');
  await settleJsonEffect(h2, 'bridge.open', {
    accepted: true,
    integrationReady: true,
    requestId: bridge.command.requestId,
    state: 'open',
  });

  const harnessOperations: string[] = [];
  const collections: string[] = [];
  let opened: EffectCommand | null = null;
  let environmentPackage: AgentEnvironmentPackage | null = null;
  const contextFiles = new Map<string, Buffer>();
  let importCount = 0;
  let resumeDigest: string | null = null;
  let started: EffectCommand | null = null;
  const startupDeadline = Date.now() + 30_000;
  while (!started && Date.now() < startupDeadline) {
    throwIfFailed(taskFailure);
    const imported = await pollEffect(h2, 'reference.import');
    if (imported.status === 200) {
      importCount += 1;
      const metadata = verifyImportedFile(imported);
      if (metadata.slot === 'package-config') {
        assert.equal(importCount, 1, 'The canonical AEP must be the first Turn import.');
        assert.equal(environmentPackage, null, 'NanoHost imported more than one canonical AEP.');
        environmentPackage = AgentEnvironmentPackageSchema.parse(
          JSON.parse(imported.bodyBytes.toString('utf8'))
        );
        assert.equal(
          metadata.relativePath,
          `${environmentPackage.scope.launchId}/config/package.json`
        );
        assert.deepEqual(environmentPackage.runtime.environment, {
          imageDigest: smokeImageDigest,
          ...smokeImageDefaults,
        });
      } else if (metadata.slot === 'context') {
        assert.ok(environmentPackage, 'NanoHost imported Context before the canonical AEP.');
        const contextPrefix: string = `${environmentPackage.scope.launchId}/context/`;
        assert.ok(metadata.relativePath.startsWith(contextPrefix));
        contextFiles.set(metadata.relativePath.slice(contextPrefix.length), imported.bodyBytes);
      } else {
        assert.fail(`Unexpected Worker MCP smoke import slot: ${metadata.slot}`);
      }
      await settleJsonEffect(h2, 'reference.import', {
        byteLength: imported.bodyBytes.byteLength,
        reference: `sandbox://${sandboxId}/${metadata.slot}/${metadata.relativePath}`,
        requestId: metadata.requestId,
      });
      continue;
    }
    assert.equal(imported.status, 204, responseFailure('reference.import poll', imported));
    const collection = await pollEffect(h2, 'workspace.collect');
    if (collection.status === 200) {
      collections.push(await settleEmptyWorkspaceCollection(h2, collection));
      continue;
    }
    assert.equal(collection.status, 204, responseFailure('workspace.collect poll', collection));
    const nextHarness = await pollHarness(h2, integrationBindingRef, sandboxBindingRef);
    if (nextHarness.status === 200) {
      const command = parseJson(nextHarness, 'Harness startup command');
      if (command.operation === 'session.open') {
        assert.equal(opened, null, 'NanoHost opened more than one AgentSession.');
        assert.ok(environmentPackage, 'NanoHost opened the AgentSession before its AEP import.');
        opened = command;
        assert.equal(environmentPackage.scope.launchId, opened.body.launchId);
        assert.equal(environmentPackage.scope.workspaceId, opened.body.workspaceId);
        assert.equal(environmentPackage.scope.threadId, opened.body.threadId);
        harnessOperations.push(opened.operation);
        resumeDigest = resolveModeledResumeDigest(opened.body.resume, input.expectedResume);
        await settleHarness(h2, integrationBindingRef, sandboxBindingRef, opened, {
          maxActiveTurns: opened.body.maxActiveTurns,
          nativeHandleDigest: resumeDigest,
          nativeHandleState: resumeDigest ? 'ready' : 'pending',
          state: 'open',
        });
      } else {
        assert.ok(opened, 'NanoHost started a Turn before opening its AgentSession.');
        started = command;
        assert.equal(started.operation, 'turn.start');
      }
    } else {
      assert.equal(nextHarness.status, 204, responseFailure('Harness poll', nextHarness));
      await sleep(10);
    }
  }
  assert.ok(started, 'NanoHost Harness turn.start was not dispatched after Turn imports.');
  assert.ok(environmentPackage, 'NanoHost did not import the canonical AgentSession AEP.');
  const contextManifestBytes = contextFiles.get('package.json');
  assert.ok(contextManifestBytes, 'NanoHost did not import the Context Package manifest.');
  const contextManifest = JSON.parse(contextManifestBytes.toString('utf8')) as ContextManifest;
  const contextInputId = `context_${environmentPackage.scope.turnId}`;
  const contextInputs = environmentPackage.workspace.inputs.filter(
    (input) => input.id === contextInputId
  );
  assert.equal(contextInputs.length, 1);
  assert.ok(contextInputs[0]);
  assert.equal(
    contextInputs[0].target,
    `/openkit/sessions/${environmentPackage.scope.launchId}/context`
  );
  assert.equal(contextManifest.contextPackageId, `ctxpkg_${environmentPackage.scope.turnId}`);
  assert.equal(started.body.contextPackageId, contextManifest.contextPackageId);
  assert.equal(contextManifest.workspaceId, environmentPackage.scope.workspaceId);
  assert.equal(contextManifest.threadId, environmentPackage.scope.threadId);
  assert.equal(contextManifest.turnId, environmentPackage.scope.turnId);
  assert.deepEqual(
    [...contextFiles.keys()].sort(),
    [...contextManifest.fileInventory.map((file) => file.path), 'package.json'].sort()
  );
  harnessOperations.push(started.operation);
  const capabilityToken = requireString(started.body.capabilityToken, 'Capability token');
  const workerControlToken = requireString(started.body.workerControlToken, 'Worker-control token');
  const inferenceToken = requireString(started.body.inferenceToken, 'Inference token');
  const distinctTokenCount = new Set([capabilityToken, workerControlToken, inferenceToken]).size;
  assert.equal(distinctTokenCount, 3);
  assert.equal(started.body.launchId, environmentPackage.scope.launchId);
  assert.equal(started.body.packageSnapshotId, environmentPackage.snapshotId);
  assert.equal(
    started.body.aepRef,
    `/openkit/sessions/${environmentPackage.scope.launchId}/config/package.json`
  );
  assert.equal(
    started.body.contextRef,
    `/openkit/sessions/${environmentPackage.scope.launchId}/context`
  );
  assert.equal(started.body.turnId, environmentPackage.scope.turnId);
  const lineage = {
    launchId: environmentPackage.scope.launchId,
    packageSnapshotId: environmentPackage.snapshotId,
    requestId: requireString(environmentPackage.scope.requestId, 'AEP request identity'),
    threadId: environmentPackage.scope.threadId,
    turnId: environmentPackage.scope.turnId,
    workspaceId: environmentPackage.scope.workspaceId,
  };
  const heartbeat = await requestHttp2(
    h2,
    'POST',
    '/worker-control/heartbeat',
    JSON.stringify({
      body: {
        message: null,
        processKeyHash: createHash('sha256').update('worker-mcp-smoke').digest('base64url'),
        status: 'starting',
      },
      lineage,
      operation: 'heartbeat',
      schemaVersion: 2,
      sequence: 0,
    }),
    { authorization: `Bearer ${workerControlToken}`, 'content-type': 'application/json' }
  );
  assert.equal(heartbeat.status, 200, responseFailure('Worker heartbeat', heartbeat));

  const event = (sequence: number, type: string, data: object) => ({
    kind: 'event',
    lineage,
    schemaVersion: 1,
    sequence,
    event: { type, data },
  });
  const append = (record: ReturnType<typeof event>) =>
    requestHttp2(h2, 'POST', '/worker-control/events/append', JSON.stringify({ lineage, record }), {
      authorization: `Bearer ${workerControlToken}`,
      'content-type': 'application/json',
    });
  assert.equal(environmentPackage.observability.captureCoverage.value, 'on');
  const observationBody = Buffer.from('L3 restricted observation body');
  const observation = event(5, 'observation.recorded', {
    observationId: 'l3-live-observation',
    sourceRef: 'l3-worker-capture',
    sourceSequence: 0,
    observedAt: new Date().toISOString(),
    fact: {
      kind: 'assistant',
      phase: 'updated',
      runtimeOriginRef: null,
      messageRef: 'l3-observation',
      representation: 'delta',
    },
    content: {
      state: 'expected',
      boundary: 'assistant.text',
      mediaType: 'text/plain',
      bytes: observationBody.length,
      sha256: `sha256:${createHash('sha256').update(observationBody).digest('hex')}`,
      chunkCount: 1,
    },
  });
  const chunk = event(6, 'observation.content.chunk', {
    observationId: 'l3-live-observation',
    chunkIndex: 0,
    byteOffset: 0,
    encoding: 'base64',
    data: observationBody.toString('base64'),
  });
  // The first live observation can already be committing when the result and the Worker call arrive.
  const metadataAppend = append(observation);
  void metadataAppend.catch(() => undefined);
  await input.delayedAck?.wait(1);
  const artifact =
    expectedMcpCalls === 1
      ? submitWorkerArtifact(h2, capabilityToken, lineage.launchId)
      : undefined;
  void artifact?.catch(() => undefined);
  const result = settleHarness(h2, integrationBindingRef, sandboxBindingRef, started, {
    nativeHandleDigest: resumeDigest,
    nativeHandleState: resumeDigest ? 'ready' : 'pending',
    state: 'started',
  });
  const [metadata, harnessResult] = await Promise.allSettled([metadataAppend, result]);
  if (harnessResult.status === 'rejected') {
    const artifactFailure = await artifact?.then(
      () => null,
      (error: unknown) => error
    );
    throw new AggregateError(
      [harnessResult.reason, artifactFailure].filter(Boolean),
      `Harness contention: ${String(harnessResult.reason)}; capability: ${String(artifactFailure)}`
    );
  }
  if (metadata.status === 'rejected') throw metadata.reason;
  assert.equal(
    metadata.value.status,
    200,
    responseFailure('Live Worker observation', metadata.value)
  );
  const artifactId = await artifact;
  const delayedAck = input.delayedAck;
  const toolInference = () => inferWorkerTool(h2, inferenceToken, environmentPackage);
  const bodyAppend = delayedAck ? Promise.withResolvers<Http2Response>() : undefined;
  if (bodyAppend && delayedAck) {
    delayedAck.beforeToolOutput(async () => {
      // The Provider already received the request. Hold its first output until Main owns
      // a committed Native observation ACK, then exercise the stream delivery recheck.
      void append(chunk).then(bodyAppend.resolve, bodyAppend.reject);
      await delayedAck.wait(2);
    });
  }
  const [body, toolCall] = await Promise.all([
    bodyAppend?.promise ?? append(chunk),
    toolInference(),
  ]);
  assert.equal(body.status, 200, responseFailure('Worker observation body', body));

  const mcpClient = new Client({ name: 'openkit-public-worker-mcp-l3', version: '1.0.0' });
  let toolResult: string;
  try {
    await mcpClient.connect(
      new StreamableHTTPClientTransport(new URL('http://nanocore.test/capabilities/mcp/echo'), {
        fetch: h2Fetch(h2),
        requestInit: { headers: { authorization: `Bearer ${capabilityToken}` } },
      })
    );
    const tools = await mcpClient.listTools();
    const toolNames = tools.tools.map((tool) => tool.name);
    assert.deepEqual(toolNames, ['echo']);
    const result = await mcpClient.callTool({
      arguments: JSON.parse(toolCall.function.arguments),
      name: toolCall.function.name,
    });
    assert.deepEqual(result.content, [{ text: 'l3-public', type: 'text' }]);
    toolResult = JSON.stringify(result.content);
    const structured = result.structuredContent;
    assert.ok(
      structured !== null && typeof structured === 'object' && !Array.isArray(structured),
      'MCP echo result must carry structured content.'
    );
    const details = structured as Record<string, unknown>;
    assert.equal(details.message, 'l3-public');
  } finally {
    await mcpClient.close();
  }
  await assertWorkerInferenceAnswer(h2, inferenceToken, environmentPackage, toolCall, toolResult);
  assert.deepEqual(
    callLog,
    Array.from({ length: expectedMcpCalls }, () => 'l3-public')
  );

  const terminalBody = {
    evidenceManifestDigests: {},
    status: 'completed',
    stopReason: 'completed',
  };
  const jsonLines = (records: ReturnType<typeof event>[]) =>
    Buffer.from(`${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const terminalBytes = jsonLines([observation, event(7, 'turn.completed', terminalBody)]);
  const observationSource = jsonLines([observation, chunk]);
  const finalStatus = await requestHttp2(
    h2,
    'POST',
    '/worker-control/final-status',
    JSON.stringify({
      body: terminalBody,
      lineage,
      operation: 'final_status',
      schemaVersion: 2,
      sequence: 7,
    }),
    { authorization: `Bearer ${workerControlToken}`, 'content-type': 'application/json' }
  );
  assert.equal(finalStatus.status, 200, responseFailure('Worker final status', finalStatus));

  const exports: Array<{ presence: string; relativePath: string }> = [];
  const inspected = await (async () => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      throwIfFailed(taskFailure);
      const exported = await pollEffect(h2, 'file.export');
      if (exported.status === 200) {
        const command = parseJson(exported, 'file.export command');
        exports.push({ presence: command.presence, relativePath: command.relativePath });
        if (String(command.relativePath).endsWith('/runtime/observations/5.jsonl')) {
          await settleFileExport(h2, command, observationSource);
        } else if (command.presence === 'optional') {
          await settleJsonEffect(h2, 'file.export', {
            requestId: command.requestId,
            state: 'absent',
          });
        } else {
          assert.equal(command.presence, 'required');
          const bytes = String(command.relativePath).endsWith('events.jsonl')
            ? terminalBytes
            : Buffer.alloc(0);
          await settleFileExport(h2, command, bytes);
        }
        continue;
      }
      assert.equal(exported.status, 204, responseFailure('file.export poll', exported));
      const collection = await pollEffect(h2, 'workspace.collect');
      if (collection.status === 200) {
        collections.push(await settleEmptyWorkspaceCollection(h2, collection));
        continue;
      }
      assert.equal(collection.status, 204, responseFailure('workspace.collect poll', collection));
      const nextHarness = await pollHarness(h2, integrationBindingRef, sandboxBindingRef);
      if (nextHarness.status === 200) {
        const command = parseJson(nextHarness, 'session.inspect command');
        assert.equal(command.operation, 'session.inspect');
        return command;
      }
      assert.equal(nextHarness.status, 204, responseFailure('Harness poll', nextHarness));
      await sleep(10);
    }
    throw new Error('Timed out waiting for Harness session.inspect.');
  })();
  harnessOperations.push(inspected.operation);
  const reusableHandle = input.reusableHandle === true;
  const inspectedHandleDigest = reusableHandle ? 'a'.repeat(64) : resumeDigest;
  await settleHarness(h2, integrationBindingRef, sandboxBindingRef, inspected, {
    childState: 'absent',
    cleanupState: 'clean',
    nativeHandleDigest: inspectedHandleDigest,
    nativeHandleState: inspectedHandleDigest ? 'ready' : 'pending',
    state: !reusableHandle && resumeDigest ? 'failed' : 'open',
  });

  const taskResponse = await taskPromise;
  assert.equal(taskResponse.status, 202, `Task start returned ${taskResponse.status}.`);
  const admitted = StartTaskModeResponseSchema.parse(await taskResponse.json());
  assert.equal(admitted.turn?.id, environmentPackage.scope.turnId);
  let task = admitted;

  let bridgeClosed = false;
  let sandboxDeleted = false;
  let memberCloseSettled = false;
  const closeBudgetMs = 30_000;
  const closeDeadline = Date.now() + closeBudgetMs;
  const stopReplay = new AbortController();
  const replaySignal = AbortSignal.any([stopReplay.signal, AbortSignal.timeout(closeBudgetMs)]);
  let replayInFlight: Promise<void> | undefined;

  // A terminal replay joins the closeout that only this peer can settle. Observe the
  // acknowledgement at response arrival, even if it changes while reading the body.
  const replayTask = async () => {
    const replay = await fetchWhenCaptureAllows(`${app.baseUrl}/api/app/operations/task.start`, {
      body: JSON.stringify(taskInput),
      headers: {
        authorization: `Bearer ${app.administratorToken}`,
        'content-type': 'application/json',
        'x-openkit-request-id': requestId,
      },
      method: 'POST',
      signal: replaySignal,
    });
    assert.equal(replay.status, 202, `Task replay returned ${replay.status}.`);
    const settledAtResponse = memberCloseSettled;
    const replayBody = StartTaskModeResponseSchema.parse(await replay.json());
    assert.equal(replayBody.turn?.id, admitted.turn.id);
    task = replayBody;
    if (reusableHandle && task.state === 'completed')
      assert.ok(
        settledAtResponse,
        'The Task completed before its exact member close acknowledgement settled (K5).'
      );
  };

  try {
    while (task.state !== 'completed' && Date.now() < closeDeadline) {
      throwIfFailed(taskFailure);
      if (!replayInFlight) {
        assert.notEqual(task.turn?.status, 'failed', 'The admitted Task failed before closeout.');
        replayInFlight = replayTask().then(
          () => {
            replayInFlight = undefined;
          },
          (error) => {
            taskFailure = error;
          }
        );
      }
      const exported = await pollEffect(h2, 'file.export');
      if (exported.status === 200) {
        const command = parseJson(exported, 'file.export command');
        exports.push({ presence: command.presence, relativePath: command.relativePath });
        if (command.relativePath.endsWith('/runtime/observations/5.jsonl')) {
          await settleFileExport(h2, command, observationSource);
        } else if (command.presence === 'optional') {
          await settleJsonEffect(h2, 'file.export', {
            requestId: command.requestId,
            state: 'absent',
          });
        } else {
          assert.equal(command.presence, 'required');
          const bytes = String(command.relativePath).endsWith('events.jsonl')
            ? terminalBytes
            : Buffer.alloc(0);
          await settleFileExport(h2, command, bytes);
        }
        continue;
      }
      assert.equal(exported.status, 204, responseFailure('file.export poll', exported));
      const collection = await pollEffect(h2, 'workspace.collect');
      if (collection.status === 200) {
        collections.push(await settleEmptyWorkspaceCollection(h2, collection));
        continue;
      }
      assert.equal(collection.status, 204, responseFailure('workspace.collect poll', collection));
      // After Sandbox deletion the Harness binding is closed, so a later poll is 401.
      if (!sandboxDeleted) {
        const nextHarness = await pollHarness(h2, integrationBindingRef, sandboxBindingRef);
        if (nextHarness.status === 200) {
          const command = parseJson(nextHarness, 'closeout session.close command');
          assert.equal(command.operation, 'session.close');
          assert.equal(command.body.launchId, environmentPackage.scope.launchId);
          harnessOperations.push(command.operation);
          await settleHarness(h2, integrationBindingRef, sandboxBindingRef, command, {
            childState: 'absent',
            privateState: 'absent',
            state: 'closed',
          });
          memberCloseSettled = true;
          continue;
        }
        assert.equal(nextHarness.status, 204, responseFailure('Harness poll', nextHarness));
      }
      if (!bridgeClosed) {
        const closing = await pollEffect(h2, 'bridge.close');
        if (closing.status === 200) {
          const command = parseJson(closing, 'closeout bridge.close command');
          assert.equal(command.sandboxId, sandboxId);
          await settleJsonEffect(h2, 'bridge.close', {
            requestId: command.requestId,
            sandboxId: command.sandboxId,
            state: 'closed',
          });
          bridgeClosed = true;
          continue;
        }
        assert.equal(closing.status, 204, responseFailure('closeout bridge.close poll', closing));
      }
      if (bridgeClosed && !sandboxDeleted) {
        const deleting = await pollEffect(h2, 'sandbox.delete');
        if (deleting.status === 200) {
          const command = parseJson(deleting, 'closeout sandbox.delete command');
          assert.equal(command.sandboxId, sandboxId);
          assert.equal(command.incarnationId, incarnationId);
          await settleJsonEffect(h2, 'sandbox.delete', {
            writerObservation: detachedWriter(sandbox.command.storage),
            requestId: command.requestId,
            sandboxId: command.sandboxId,
            incarnationId: command.incarnationId,
            state: 'deleted',
            proofKind: 'exact',
            originPhysicalEpoch: input.physicalEpoch,
            observingPhysicalEpoch: input.physicalEpoch,
          });
          sandboxDeleted = true;
          continue;
        }
        assert.equal(
          deleting.status,
          204,
          responseFailure('closeout sandbox.delete poll', deleting)
        );
      }
      if (sandboxDeleted && (await pollDetachedStorage(h2, sandbox.command.storage))) continue;

      await sleep(10);
    }
  } finally {
    stopReplay.abort();
    await replayInFlight;
  }
  if (task.state !== 'completed') {
    throw new Error(
      `Closeout did not finish: state=${task.state} turn=${task.turn?.status} memberClose=${memberCloseSettled}`
    );
  }
  throwIfFailed(taskFailure);
  if (reusableHandle) {
    assert.ok(memberCloseSettled, 'Terminal member closeout session.close was not dispatched.');
  }
  assert.deepEqual(
    harnessOperations,
    reusableHandle
      ? ['session.open', 'turn.start', 'session.inspect', 'session.close']
      : ['session.open', 'turn.start', 'session.inspect']
  );
  const captureRelativeRoot = `${environmentPackage.scope.threadId}/codex/capture/${environmentPackage.scope.turnId}/`;
  assert.deepEqual(exports, [
    { presence: 'required', relativePath: `${captureRelativeRoot}events.jsonl` },
    { presence: 'optional', relativePath: `${captureRelativeRoot}items.jsonl` },
  ]);
  assert.equal(task.state, 'completed');
  assert.equal(task.turn?.status, 'completed');
  assert.equal(Object.hasOwn(task.turn, 'humanGate'), false);
  const attention = ListHumanAttentionResponseSchema.parse(
    await publicOperation(app, 'attention.list', { workspaceId })
  );
  const expectedArtifact = artifactId ? { artifactId, turnId: task.turn.id } : input.priorArtifact;
  assert.deepEqual(
    attention.items.map(({ kind, artifactId, artifactVersion, turnId }) => ({
      kind,
      artifactId,
      artifactVersion,
      turnId,
    })),
    expectedArtifact ? [{ kind: 'artifact_review', artifactVersion: 1, ...expectedArtifact }] : [],
    'Only the submitted Artifact should require attention.'
  );
  assert.equal(task.turn?.id, environmentPackage.scope.turnId);

  if (artifactId) {
    const artifact = await publicOperation<{
      title: string;
      content: { byteLength: number };
      contentDigest: string;
      origin: { turnId: string };
    }>(app, 'artifact.read', { artifactId, workspaceId });
    assert.equal(artifact.title, 'L3 artifact');
    assert.equal(artifact.content.byteLength, artifactBytes.length);
    assert.equal(
      artifact.contentDigest,
      `sha256:${createHash('sha256').update(artifactBytes).digest('hex')}`
    );
    assert.equal(artifact.origin.turnId, task.turn.id);
  }
  await assertPublicDurableOutcome(app, workspaceId, threadId, task.turn.id);
  const initialCollection = resumeDigest ? 'capture' : 'baseline';
  assert.deepEqual(
    collections,
    reusableHandle ? [initialCollection, 'capture'] : [initialCollection, 'capture', 'capture']
  );
  assert.ok(importCount >= 1);
  return {
    turnId: task.turn.id,
    sandboxId,
    sandboxBindingRef,
    integrationBindingRef,
    incarnationId,
    physicalEpoch: input.physicalEpoch,
    storage: sandbox.command.storage,
    artifactId,
    launchId: environmentPackage.scope.launchId,
    nativeHandleDigest: inspectedHandleDigest,
  };
}

const inferencePrompt = { role: 'user', content: 'Call echo, then answer with its result.' };
const inferenceTool = {
  type: 'function',
  function: {
    name: 'echo',
    description: 'Echo the supplied message.',
    parameters: {
      type: 'object',
      properties: { message: { type: 'string' } },
      required: ['message'],
    },
  },
};

interface InferenceToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** Drives the real gateway and raw-output accounting from the authenticated Native listener. */
async function postWorkerInference(
  h2: ClientHttp2Session,
  token: string,
  environmentPackage: AgentEnvironmentPackage,
  messages: readonly object[],
  label: string
) {
  assert.equal(environmentPackage.llm.mode, 'gateway');
  const model = requireString(environmentPackage.llm.routes[0]?.model, 'Worker model');
  const response = await requestHttp2(
    h2,
    'POST',
    '/inference/v1/chat/completions',
    JSON.stringify({
      model,
      messages,
      stream: true,
      tools: [inferenceTool],
      openkit_runtime_hint: {
        runtimeFamily: 'codex',
        requestKind: 'turn',
        nativeSessionId: environmentPackage.scope.launchId,
        nativeThreadId: environmentPackage.scope.threadId,
      },
    }),
    { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  );
  if (response.status !== 200) {
    const { error } = JSON.parse(response.body) as { error?: { code?: string } };
    throw new Error(`${label} returned ${response.status} (${error?.code ?? 'unknown'}).`);
  }
  const frames = response.body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice(6));
  assert.equal(frames.pop(), '[DONE]', `${label} must finish its SSE stream.`);
  return frames.map((frame) => {
    const value = JSON.parse(frame) as {
      error?: { code?: string };
      choices?: Array<{
        delta: {
          content?: string;
          tool_calls?: Array<{
            index: number;
            id?: string;
            function: { name?: string; arguments: string };
          }>;
        };
      }>;
    };
    assert.equal(value.error, undefined, `${label} returned an SSE error.`);
    return value.choices?.[0]?.delta;
  });
}

async function inferWorkerTool(
  h2: ClientHttp2Session,
  token: string,
  environmentPackage: AgentEnvironmentPackage
): Promise<InferenceToolCall> {
  const frames = await postWorkerInference(
    h2,
    token,
    environmentPackage,
    [inferencePrompt],
    'Worker tool inference'
  );
  const tools = frames.flatMap((delta) => delta?.tool_calls ?? []);
  const start = tools[0];
  assert.ok(start);
  assert.ok(tools.every((part) => part.index === start.index));
  const name = requireString(start.function.name, 'Tool name');
  assert.equal(name, 'echo');
  const argumentsJson = tools.map((part) => part.function.arguments).join('');
  assert.deepEqual(JSON.parse(argumentsJson), { message: 'l3-public' });
  return {
    id: requireString(start.id, 'Tool call id'),
    type: 'function',
    function: { name, arguments: argumentsJson },
  };
}

async function assertWorkerInferenceAnswer(
  h2: ClientHttp2Session,
  token: string,
  environmentPackage: AgentEnvironmentPackage,
  tool: InferenceToolCall,
  result: string
) {
  const frames = await postWorkerInference(
    h2,
    token,
    environmentPackage,
    [
      inferencePrompt,
      { role: 'assistant', content: null, tool_calls: [tool] },
      { role: 'tool', tool_call_id: tool.id, content: result },
    ],
    'Worker answer inference'
  );
  assert.equal(frames.map((delta) => delta?.content ?? '').join(''), 'L3 inference complete');
}

async function waitForHeldWorkerAcknowledgement(
  root: string,
  sequence: number | 'restart-admit'
): Promise<void> {
  const marker = join(root, `held-${sequence}`);
  const deadline = performance.now() + 5_000;
  while (!existsSync(marker)) {
    assert.ok(performance.now() < deadline, `Native acknowledgement ${sequence} was not held.`);
    await sleep(5);
  }
}

/** Local model stub emits a tool call, then requires its real MCP result before answering. */
async function startInferenceProvider() {
  const calls: string[] = [];
  let beforeToolOutput: (() => Promise<void>) | undefined;
  const server = createHttpServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        model: string;
        messages: Array<{ role: string; content: unknown }>;
        stream: boolean;
      };
      assert.equal(body.stream, true);
      const result = body.messages.find((message) => message.role === 'tool');
      if (result) assert.match(JSON.stringify(result.content), /l3-public/);
      else if (beforeToolOutput) {
        const callback = beforeToolOutput;
        beforeToolOutput = undefined;
        await callback();
      }
      calls.push(result ? 'answer' : 'tool');
      const base = {
        id: `l3-${randomUUID()}`,
        object: 'chat.completion.chunk',
        created: 1,
        model: body.model,
      };
      const send = (delta: object, finish_reason: string | null = null) => {
        response.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta, finish_reason }],
            ...(finish_reason
              ? { usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 } }
              : {}),
          })}\n\n`
        );
      };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      send(
        result
          ? { role: 'assistant', content: 'L3 inference complete' }
          : {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_l3_echo',
                  type: 'function',
                  function: { name: 'echo', arguments: JSON.stringify({ message: 'l3-public' }) },
                },
              ],
            }
      );
      send({}, result ? 'stop' : 'tool_calls');
      response.end('data: [DONE]\n\n');
    } catch {
      response.statusCode = 500;
      response.end();
    }
  });
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', ready);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    calls,
    beforeToolOutput(callback: () => Promise<void>) {
      assert.equal(beforeToolOutput, undefined);
      beforeToolOutput = callback;
    },
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** Exercises the same built-in Work MCP and native file export used by hosted golden. */
async function submitWorkerArtifact(
  h2: ClientHttp2Session,
  capabilityToken: string,
  launchId: string
): Promise<string> {
  const client = new Client({ name: 'openkit-public-work-l3', version: '1.0.0' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL('http://nanocore.test/capabilities/mcp/openkit-work'),
        {
          fetch: h2Fetch(h2),
          requestInit: { headers: { authorization: `Bearer ${capabilityToken}` } },
        }
      )
    );
    let failure: unknown;
    const result = client.callTool({
      name: 'work_artifact_submit',
      arguments: {
        requestId: randomUUID(),
        path: `/openkit/sessions/${launchId}/outputs/golden-l3.txt`,
        title: 'L3 artifact',
        kind: 'file',
        mediaType: 'text/plain',
      },
    });
    void result.then(
      (value) => {
        if (value.isError) failure = new Error('Work artifact submission refused.');
      },
      (error: unknown) => {
        failure = error;
      }
    );
    const exported = await waitForEffect(h2, 'file.export', () => failure);
    assert.equal(exported.command.slot, 'turn-output');
    assert.equal(exported.command.relativePath, `${launchId}/outputs/golden-l3.txt`);
    await settleFileExport(h2, exported.command, artifactBytes);
    const submitted = await result;
    assert.notEqual(submitted.isError, true);
    const payload = submitted.structuredContent as { artifactId?: string } | undefined;
    return requireString(payload?.artifactId, 'Submitted Artifact id');
  } finally {
    await client.close();
  }
}

describe('public Worker MCP lifecycle', () => {
  it(
    'runs sibling Workspace Turns and resumes the original Thread after Core and NanoHost restart',
    runPublicWorkerMcpLifecycle,
    150_000
  );
});
/** Invokes one registered operation with the same public request identity in body and header. */
async function publicOperation<T = unknown>(
  app: PublicApp,
  operation: string,
  body: Record<string, unknown>,
  status = 200
): Promise<T> {
  const response = await fetchWhenCaptureAllows(`${app.baseUrl}/api/app/operations/${operation}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      ...(operation === 'nanohost.enroll' || operation === 'worker-environment.activate'
        ? { cookie: app.ownerCookie }
        : { authorization: `Bearer ${app.administratorToken}` }),
      'content-type': 'application/json',
      ...(typeof body.requestId === 'string' ? { 'x-openkit-request-id': body.requestId } : {}),
    },
  });
  recordLifecycleStage(`operation.${operation}`);
  if (response.status !== status) throw await publicOperationFailure(operation, response);
  return (await response.json()) as T;
}

/** Reports only the bounded public status/code, never a response message or payload. */
async function publicOperationFailure(operation: string, response: Response): Promise<Error> {
  const failure: unknown = await response.json().catch(() => null);
  const value = failure && typeof failure === 'object' && 'code' in failure ? failure.code : null;
  const code =
    typeof value === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(value) ? value : 'unknown';
  return new Error(`${operation} returned ${response.status} (${code}).`);
}

/** Produces and confirms the exact image candidate through the public environment owner. */
async function prepareAndActivateEnvironment(
  app: PublicApp,
  host: ClientHttp2Session,
  administrationThreadId: string
) {
  const file = await publicOperation<RuntimeConfigFileReadResponse>(app, 'runtime.file-read', {
    id: 'agents/codex.agent.jsonc',
  });
  const pending = publicOperation<WorkerEnvironmentAccepted>(
    app,
    'worker-environment.prepare',
    {
      administrationThreadId,
      configuration: {
        expectedRevision: requireString(file.file.revision, 'Agent configuration revision'),
        fileId: file.file.id,
      },
      declaration: runtimeImage,
      replaceNow: null,
      requestId: randomUUID(),
      target: { agentId: 'agent_codex_host', kind: 'agent' },
    },
    202
  );
  const accepted = await settlePendingImage(host, pending, true);
  const deadline = performance.now() + 30_000;
  let detail: { preparation?: WorkerEnvironmentPreparationView };
  do {
    detail = await publicOperation(app, 'turn.read', {
      ...accepted,
      threadId: administrationThreadId,
    });
    if (detail.preparation?.state !== 'pending') break;
    await sleep(50);
  } while (performance.now() < deadline);
  if (detail.preparation?.state !== 'resolved')
    throw new Error('Worker preparation did not resolve.');
  const prepared = detail.preparation.result;
  assert.equal(prepared.image.digest, smokeImageDigest);
  const activation = publicOperation(app, 'worker-environment.activate', {
    affectedStorage: prepared.affectedStorage,
    configuration: prepared.configuration,
    confirmation: prepared.activationConfirmation,
    replaceNow: prepared.replaceNow,
    resolvedCandidate: prepared.resolvedCandidate,
    target: prepared.target,
    requestId: randomUUID(),
  });
  await settlePendingImage(host, activation, true);
}

/** Supplies host observations only after the real public owner dispatches each fixed image effect. */
async function settlePendingImage<T>(
  host: ClientHttp2Session,
  pending: Promise<T>,
  acquire: boolean
): Promise<T> {
  let failure: unknown = null;
  let finished = false;
  void pending.then(
    () => {
      finished = true;
    },
    (error: unknown) => {
      failure = error;
      finished = true;
    }
  );
  const inspection = await answerImageAcquiresUntilInspect(host, () => failure, acquire);
  assert.equal(inspection.command.imageDigest, smokeImageDigest);
  await settleJsonEffect(host, 'image.inspect', {
    requestId: inspection.command.requestId,
    digest: smokeImageDigest,
    environmentDefaults: smokeImageDefaults,
    platform: { architecture: 'arm64', os: 'linux' },
    releaseIdentity: workerReleaseIdentity,
    storageLayout: {
      family: 'openkit-worker',
      gid: 1000,
      uid: 1000,
      version: '1',
      targets: [{ target: '/workspace' }, { target: '/openkit/threads' }],
      workingDirectory: '/workspace',
    },
  });
  if (!acquire) {
    // The native host sweeps fixed lanes after the image result while activation publishes defaults.
    // This fresh activation has no resident storage inspection to deliver.
    do {
      throwIfFailed(failure);
      const storagePoll = await pollEffect(host, 'storage.inspect');
      assert.equal(
        storagePoll.status,
        204,
        responseFailure('Activation storage.inspect poll', storagePoll)
      );
      if (!finished) await sleep(2);
    } while (!finished);
  }
  return pending;
}

/** Replaces the old private SQL/store observations with their actual public owning projections. */
async function assertPublicDurableOutcome(
  app: PublicApp,
  workspaceId: string,
  threadId: string,
  turnId: string
) {
  const usage = await publicOperation<CapabilityUsageResponse>(app, 'usage.read', {
    workspaceId,
  });
  const calls = usage.capabilityCalls.filter(
    (call) =>
      call.turnId === turnId && call.operation === 'tools/call' && call.serviceRef === 'echo'
  );
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.status, 'succeeded');
  assert.ok(requireString(call.schemaSnapshotId, 'Retained schema snapshot reference'));
  const records = usage.usageRecords.filter(
    (record) => record.capabilityCallId === call.id && record.unit === 'tool_calls'
  );
  assert.deepEqual(
    records.map(({ quantity, unit }) => ({ quantity, unit })),
    [{ quantity: 1, unit: 'tool_calls' }]
  );
  const turn = TurnReadProjectionSchema.parse(
    await publicOperation(app, 'turn.read', { workspaceId, threadId, turnId })
  );
  assert.equal(turn.id, turnId);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.error, null);
  assert.equal(turn.agentId, 'agent_codex_host');
  const item = turn.items.find(
    (candidate) =>
      candidate.type === 'tool-call' && candidate.server === 'echo' && candidate.tool === 'echo'
  );
  assert.ok(item && item.type === 'tool-call', 'The Turn must retain the echo Tool-call Item.');
  assert.equal(call.itemId, item.id);
  assert.deepEqual(
    { server: item.server, tool: item.tool, type: item.type, status: item.status },
    { server: 'echo', tool: 'echo', type: 'tool-call', status: 'completed' }
  );
  const audit = await publicOperation<ListWorkspaceAuditEventsResponse>(
    app,
    'audit.workspace-list',
    { workspaceId }
  );
  assert.deepEqual(
    audit.auditEvents
      .filter((event) => event.capabilityCallId === call.id && event.action === 'capability.finish')
      .map(({ action, outcome }) => ({ action, outcome })),
    [{ action: 'capability.finish', outcome: 'succeeded' }]
  );
  const decisions = await publicOperation<ListWorkspacePermissionDecisionsResponse>(
    app,
    'permission.workspace-list',
    { workspaceId }
  );
  const permission = decisions.permissionDecisions.filter(
    (decision) =>
      decision.action === 'tool.use' &&
      (decision.contextSummary as { capabilityCallId?: string } | null)?.capabilityCallId ===
        call.id
  );
  const caller = await publicOperation<{ userId: string }>(app, 'caller.read', {});
  assert.deepEqual(
    permission.map((decision) => ({
      action: decision.action,
      result: decision.result,
      reasonCode: decision.reasonCode,
      enforcementPoint: decision.enforcementPoint,
      serverId: (decision.resourceSummary as { serverId?: string } | null)?.serverId,
      toolName: (decision.resourceSummary as { toolName?: string } | null)?.toolName,
      capabilityCallId: (decision.contextSummary as { capabilityCallId?: string } | null)
        ?.capabilityCallId,
      responsibleUserId: (decision.subjectSummary as { responsibleUserId?: string } | null)
        ?.responsibleUserId,
      hasPolicyRevision:
        typeof decision.policySnapshotId === 'string' &&
        decision.policySnapshotId !== '' &&
        decision.policySnapshotId !== 'unknown',
    })),
    [
      {
        action: 'tool.use',
        result: 'allow',
        reasonCode: 'workspace_role_allows_tool_use',
        enforcementPoint: 'worker.tool-call',
        serverId: 'echo',
        toolName: 'echo',
        capabilityCallId: call.id,
        responsibleUserId: caller.userId,
        hasPolicyRevision: true,
      },
    ]
  );
  assert.equal(typeof permission[0]?.subjectSummary, 'object');
  assert.ok(
    (permission[0]?.subjectSummary as { responsibleUserId?: string } | null)?.responsibleUserId
  );
  const cleanup = await publicOperation<AdministratorCleanupReadResponse>(
    app,
    'administration.cleanup-read',
    {}
  );
  for (const source of ['backend-session', 'execution-attempt']) {
    const coverage = cleanup.sources.find((candidate) => candidate.source === source);
    assert.equal(coverage?.availability, 'available');
    assert.equal(coverage?.incomplete, false);
  }
  const backends = cleanup.items.filter(
    (item) => item.source === 'backend-session' && item.target.turnId === turnId
  );
  assert.equal(backends.length, 1);
  const backend = backends[0]!;
  assert.equal(backend.source, 'backend-session');
  if (backend.source !== 'backend-session')
    throw new Error('Expected the correlated backend source.');
  assert.equal(backend.state.state, 'cleaned');
  assert.equal(backend.state.workspaceHandoffState, 'complete');
  const attempts = cleanup.items.filter(
    (item) =>
      item.source === 'execution-attempt' &&
      item.target.turnId === turnId &&
      item.target.attemptId === backend.target.attemptId
  );
  assert.equal(attempts.length, 1);
  const attempt = attempts[0]!;
  assert.equal(attempt.source, 'execution-attempt');
  if (attempt.source !== 'execution-attempt')
    throw new Error('Expected the correlated attempt source.');
  assert.equal(attempt.state.phase, 'closed');
}

/** Authors accepted configuration; public commands produce all retained lifecycle state. */
async function writeFixtureConfiguration(
  dataRoot: string,
  fixtureRoot: string,
  nanoHostPort: number,
  providerOrigin: string
) {
  const layout = JSON.parse(await readFile(join(dataRoot, 'server', 'layout.json'), 'utf8'));
  const deploymentId = DeploymentIdSchema.parse(layout.deploymentId);
  await mkdir(join(dataRoot, 'config', 'agents'), { recursive: true });
  await mkdir(join(dataRoot, 'config', 'providers'), { recursive: true });
  await writeJson(join(dataRoot, 'config', 'server.jsonc'), {
    defaults: { defaultAgentId: 'agent_codex_host' },
    mode: 'server',
    policy: { workDataCapture: { value: 'on' } },
    nanohost: {
      bind: { host: '127.0.0.1', port: nanoHostPort },
      credentialRef: 'nanohost-transport:worker-mcp-smoke',
      credentialSlots: {
        A: {
          companionPath: join(fixtureRoot, 'transport-a.json'),
          secretPath: join(fixtureRoot, 'transport-a.token'),
        },
        B: {
          companionPath: join(fixtureRoot, 'transport-b.json'),
          secretPath: join(fixtureRoot, 'transport-b.token'),
        },
      },
      deploymentId,
      identityId: 'nanohost-worker-mcp-smoke',
      rendezvousUrl: `http://127.0.0.1:${nanoHostPort}`,
    },
    schemaVersion: 1,
  });
  await writeJson(join(dataRoot, 'config', 'gateway.jsonc'), {
    defaultLogicalModelId: 'openai/gpt-5.2',
    enabled: true,
    logicalModels: [
      {
        displayName: 'openai/gpt-5.2',
        contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
        id: 'openai/gpt-5.2',
        routes: [
          {
            id: 'smoke',
            providerModel: 'openai/gpt-5.2',
            providerProfileId: 'agent-openrouter',
          },
        ],
      },
    ],
    requiredFeatures: [],
    schemaVersion: 1,
  });
  await writeJson(join(dataRoot, 'config', 'providers', 'agent-openrouter.provider.jsonc'), {
    schemaVersion: 1,
    displayName: 'Agent OpenRouter',
    id: 'agent-openrouter',
    kind: 'local',
    baseUrl: `${providerOrigin}/v1`,
    models: ['openai/gpt-5.2'],
    modelMetadata: {
      'openai/gpt-5.2': {
        limit: { context: 32_000, output: 4096 },
        modalities: { input: ['text'], output: ['text'] },
        tool_call: true,
      },
    },
  });
  await writeJson(join(dataRoot, 'config', 'agents', 'codex.agent.jsonc'), {
    defaultProfileId: 'default',
    displayName: 'Codex Agent',
    id: 'agent_codex_host',
    mcp: [{ id: 'echo' }],
    models: {
      allowedLogicalModelIds: ['openai/gpt-5.2'],
      preferredLogicalModelId: 'openai/gpt-5.2',
    },
    profiles: [{ id: 'default', mcp: [], skills: [] }],
    requiredFeatures: [],
    runtime: {
      adapter: 'codex',
      binaries: [
        { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
        { id: 'node', path: '/usr/local/bin/node' },
        { id: 'codex', path: '/usr/local/bin/codex' },
      ],
      image: runtimeImage,
      kind: 'codex',
      version: 'smoke',
    },
    sandbox: {
      backend: {
        allowedKinds: ['openshell'],
        preferred: 'openshell',
        requiredCapabilities: ['trusted-worker-inference-relay'],
      },
      credentialDeclarations: [],
      filesystem: [],
      network: [],
    },
    schemaVersion: 1,
    skills: [],
  });
}
/** Verifies one raw Context import response and returns its decoded metadata. */
function verifyImportedFile(response: Http2Response) {
  const byteLength = Number(header(response, 'x-openkit-byte-length'));
  const relativePath = decodeURIComponent(header(response, 'x-openkit-relative-path'));
  const requestId = header(response, 'x-openkit-request-id');
  const sha256 = header(response, 'x-openkit-sha256');
  const slot = header(response, 'x-openkit-slot');
  assert.equal(byteLength, response.bodyBytes.byteLength);
  assert.equal(header(response, 'content-length'), String(byteLength));
  assert.equal(sha256, `sha256:${createHash('sha256').update(response.bodyBytes).digest('hex')}`);
  return { relativePath, requestId, slot };
}

interface PeerExchangeState {
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  readonly receiptStoreId: string;
  seq: number;
  appliedRevision: number;
  desired: HostDesiredObject[];
  readonly statuses: Map<string, HostObjectStatus>;
  readonly deliveredOps: Set<string>;
  readonly requestToObject: Map<string, string>;
  readonly sandboxCreateFacts: Map<string, Record<string, unknown>>;
}

const peerExchanges = new WeakMap<ClientHttp2Session, PeerExchangeState>();
const noContentResponse: Http2Response = {
  body: '',
  bodyBytes: Buffer.alloc(0),
  headers: {},
  status: 204,
};

function requirePeerExchange(client: ClientHttp2Session): PeerExchangeState {
  const state = peerExchanges.get(client);
  assert.ok(state, 'NanoHost peer object-exchange state was not registered for HTTP/2 session.');
  return state;
}

function syntheticJsonResponse(body: object): Http2Response {
  const text = JSON.stringify(body);
  return {
    body: text,
    bodyBytes: Buffer.from(text, 'utf8'),
    headers: { 'content-type': 'application/json' },
    status: 200,
  };
}

/** Exchanges the fixture peer's current object inventory with Core and refreshes its desired set. */
async function syncPeerExchange(client: ClientHttp2Session): Promise<PeerExchangeState> {
  const state = requirePeerExchange(client);
  state.seq += 1;
  const response = await requestHttp2(
    client,
    'POST',
    NANOHOST_OBJECT_EXCHANGE_PATH,
    JSON.stringify({
      schemaVersion: 1,
      session: {
        physicalEpoch: state.physicalEpoch,
        connectionGeneration: state.connectionGeneration,
        receiptStoreId: state.receiptStoreId,
      },
      seq: state.seq,
      appliedRevision: state.appliedRevision,
      health: { status: 'healthy', ownerReviewLagMs: 0 },
      objects: [...state.statuses.values()],
    }),
    { 'content-type': 'application/json' }
  );
  assert.equal(response.status, 200, responseFailure('NanoHost object exchange', response));
  const desiredSet = parseJson(response, 'NanoHost desired set') as unknown as HostDesiredSet;
  state.appliedRevision = desiredSet.revision;
  state.desired = [...desiredSet.objects];
  for (const desired of state.desired) {
    if (desired.want === 'run' && !state.statuses.has(desired.id)) {
      state.statuses.set(desired.id, {
        id: desired.id,
        kind: desired.kind,
        phase: 'queued',
        waitsFor: [],
      });
    }
  }
  const activeIds = new Set(
    state.desired.filter((item) => item.want !== 'forget').map((item) => item.id)
  );
  for (const id of [...state.statuses.keys()]) {
    if (!activeIds.has(id)) state.statuses.delete(id);
  }
  return state;
}

/** Reports one settled JSON effect through the NanoHost object-exchange inventory. */
async function settleJsonEffect(client: ClientHttp2Session, operation: string, result: object) {
  const state = requirePeerExchange(client);
  const payload = result as Record<string, unknown>;
  const requestId = requireString(payload.requestId, `${operation} request id`);
  const objectId = state.requestToObject.get(`${operation}:${requestId}`);
  assert.ok(objectId, `No desired object recorded for ${operation}:${requestId}.`);
  switch (operation) {
    case 'image.acquire':
    case 'image.inspect':
      state.statuses.set(objectId, {
        id: objectId,
        kind: 'image',
        phase: 'succeeded',
        attempt: 1,
        result: { ...payload },
      });
      break;
    case 'storage.inspect':
      state.statuses.set(objectId, {
        id: objectId,
        kind: 'storage',
        phase: 'succeeded',
        attempt: 1,
        result: { ...payload },
      });
      break;
    case 'sandbox.create': {
      const facts = { ...payload };
      state.sandboxCreateFacts.set(objectId, facts);
      state.statuses.set(objectId, {
        id: objectId,
        kind: 'sandbox',
        phase: 'attempting',
        attempt: 1,
        step: 'bridge.open',
        startedAtMs: 0,
        deadlineMs: 0,
        facts,
      });
      break;
    }
    case 'bridge.open':
      state.statuses.set(objectId, {
        id: objectId,
        kind: 'sandbox',
        phase: 'running',
        attempt: 1,
        facts: { ...(state.sandboxCreateFacts.get(objectId) ?? {}), bridgeOpen: true },
      });
      break;
    case 'bridge.close':
      state.statuses.set(objectId, {
        id: objectId,
        kind: 'sandbox',
        phase: 'releasing',
        attempt: 1,
        step: 'bridge.close',
        startedAtMs: 0,
        deadlineMs: 0,
      });
      break;
    case 'sandbox.delete':
      state.statuses.set(objectId, {
        id: objectId,
        kind: 'sandbox',
        phase: 'absent',
        proof: {
          kind: 'exact_stop',
          incarnationId: requireString(payload.incarnationId, 'Delete incarnation id'),
          sandboxId: requireString(payload.sandboxId, 'Delete sandbox id'),
          originPhysicalEpoch: requireString(
            payload.originPhysicalEpoch,
            'Delete origin physical Epoch'
          ),
          observingPhysicalEpoch: requireString(
            payload.observingPhysicalEpoch,
            'Delete observing physical Epoch'
          ),
          writerObservation:
            (payload.writerObservation as Record<string, unknown> | undefined) ?? {},
        },
      });
      break;
    case 'reference.import':
    case 'file.export':
    case 'workspace.collect':
      state.statuses.set(objectId, {
        id: objectId,
        kind: 'transfer',
        phase: 'succeeded',
        attempt: 1,
        result: { ...payload },
      });
      break;
    default:
      throw new Error(`Unsupported NanoHost object-exchange settlement: ${operation}`);
  }
  await syncPeerExchange(client);
}

/** Uploads one byte-exact required file export and reports transfer completion through object exchange. */
async function settleFileExport(client: ClientHttp2Session, command: EffectCommand, bytes: Buffer) {
  const objectId = requireString(command.requestId, 'Export request id');
  const relativePath = requireString(command.relativePath, 'Export relative path');
  const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const response = await requestHttp2(
    client,
    'POST',
    NANOHOST_OBJECT_BYTE_PATHS.exportUpload,
    bytes,
    {
      'content-length': String(bytes.byteLength),
      'content-type': 'application/octet-stream',
      'x-openkit-byte-length': String(bytes.byteLength),
      'x-openkit-object-id': objectId,
      'x-openkit-relative-path': relativePath,
      'x-openkit-request-id': objectId,
      'x-openkit-sha256': sha256,
      'x-openkit-slot': requireString(command.slot, 'Export slot'),
    }
  );
  assert.equal(response.status, 204, responseFailure('file.export result', response));
  await settleJsonEffect(client, 'file.export', {
    byteLength: bytes.byteLength,
    requestId: objectId,
    sha256,
    state: 'exported',
  });
}

/**
 * Answers every image.acquire Core dispatches, including the later acquire whose
 * reference is the digest, until image.inspect appears. A Host process starts
 * with an empty image store, so inspectImage asks acquire again by digest.
 */
async function answerImageAcquiresUntilInspect(
  client: ClientHttp2Session,
  failure: () => unknown,
  requireAcquire: boolean
) {
  const deadline = Date.now() + 30_000;
  let sawAcquire = false;
  while (Date.now() < deadline) {
    throwIfFailed(failure());
    const inspection = await pollEffect(client, 'image.inspect');
    if (inspection.status === 200) {
      if (requireAcquire && !sawAcquire) {
        throw new Error('image.inspect arrived before image.acquire.');
      }
      return { command: parseJson(inspection, 'image.inspect command'), response: inspection };
    }
    assert.equal(inspection.status, 204, responseFailure('image.inspect poll', inspection));
    const acquire = await pollEffect(client, 'image.acquire');
    if (acquire.status === 200) {
      const command = parseJson(acquire, 'image.acquire command');
      const reference = requireString(command.imageReference, 'Image acquire reference');
      assert.ok(
        reference === runtimeImage.ref || reference === smokeImageDigest,
        `image.acquire named ${reference}.`
      );
      await settleJsonEffect(client, 'image.acquire', {
        digest: smokeImageDigest,
        requestId: command.requestId,
      });
      sawAcquire = true;
      continue;
    }
    assert.equal(acquire.status, 204, responseFailure('image.acquire poll', acquire));
    await sleep(10);
  }
  throw new Error(
    requireAcquire && !sawAcquire
      ? 'Timed out waiting for image.acquire.'
      : 'Timed out waiting for image.inspect.'
  );
}

/** Waits for one named object-exchange operation. */
async function waitForEffect(
  client: ClientHttp2Session,
  operation: string,
  failure: () => unknown
) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    throwIfFailed(failure());
    const response = await pollEffect(client, operation);
    if (response.status === 200)
      return { command: parseJson(response, `${operation} command`), response };
    assert.equal(response.status, 204, responseFailure(`${operation} poll`, response));
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${operation}.`);
}

/** Observes one pending NanoHost operation from the current object-exchange desired set. */
async function pollEffect(client: ClientHttp2Session, operation: string): Promise<Http2Response> {
  const state = await syncPeerExchange(client);
  for (const desired of state.desired) {
    const key = `${desired.id}:${operation}`;
    if (state.deliveredOps.has(key)) continue;
    let command: Record<string, unknown> | null = null;
    if (
      operation === 'image.acquire' &&
      desired.kind === 'image' &&
      desired.want === 'run' &&
      desired.spec.operation === 'acquire'
    ) {
      command = { requestId: desired.id, imageReference: desired.spec.imageReference };
    } else if (
      operation === 'image.inspect' &&
      desired.kind === 'image' &&
      desired.want === 'run' &&
      desired.spec.operation === 'inspect'
    ) {
      command = { requestId: desired.id, imageDigest: desired.spec.imageDigest };
    } else if (
      operation === 'storage.inspect' &&
      desired.kind === 'storage' &&
      desired.want === 'run' &&
      desired.spec.operation === 'inspect'
    ) {
      command = {
        requestId: desired.id,
        storageRef: desired.spec.storageRef,
        attachmentGeneration: desired.spec.attachmentGeneration,
      };
    } else if (
      operation === 'sandbox.create' &&
      desired.kind === 'sandbox' &&
      desired.want === 'run'
    ) {
      command = {
        ...(desired.spec.createInput ?? {}),
        attemptId: desired.spec.attemptId,
        backendSessionId: desired.spec.backendSessionId,
        imageDigest: desired.spec.imageDigest,
        incarnationId: desired.spec.incarnationId,
        leaseId: desired.spec.leaseId,
        originPhysicalEpoch: desired.spec.originPhysicalEpoch,
        packageSnapshotId: desired.spec.packageSnapshotId,
        policyIntent: desired.spec.policyIntent,
        requestId: desired.spec.createRequestId,
        sandboxBindingRef: desired.spec.sandboxBindingRef,
        sandboxId: desired.spec.sandboxId,
        sandboxIntegrationBindingRef: desired.spec.sandboxIntegrationBindingRef,
        storage: desired.spec.storage,
      };
    } else if (
      operation === 'bridge.open' &&
      desired.kind === 'sandbox' &&
      desired.want === 'run' &&
      state.sandboxCreateFacts.has(desired.id)
    ) {
      command = {
        incarnationId: desired.spec.incarnationId,
        requestId: desired.spec.bridgeOpenRequestId ?? desired.spec.createRequestId,
        sandboxBindingRef: desired.spec.sandboxBindingRef,
        sandboxId: desired.spec.sandboxId,
        sandboxIntegrationBindingRef: desired.spec.sandboxIntegrationBindingRef,
      };
    } else if (
      operation === 'bridge.close' &&
      desired.kind === 'sandbox' &&
      desired.want === 'absent'
    ) {
      command = {
        incarnationId: desired.spec.incarnationId,
        requestId: desired.spec.bridgeCloseRequestId ?? desired.spec.deleteRequestId,
        sandboxId: desired.spec.sandboxId,
      };
    } else if (
      operation === 'sandbox.delete' &&
      desired.kind === 'sandbox' &&
      desired.want === 'absent'
    ) {
      command = {
        incarnationId: desired.spec.incarnationId,
        requestId: desired.spec.deleteRequestId,
        sandboxId: desired.spec.sandboxId,
      };
    } else if (
      operation === 'reference.import' &&
      desired.kind === 'transfer' &&
      desired.want === 'run' &&
      desired.spec.operation === 'import'
    ) {
      const response = await requestHttp2(
        client,
        'POST',
        NANOHOST_OBJECT_BYTE_PATHS.importSource,
        JSON.stringify({ objectId: desired.id }),
        { 'content-type': 'application/json' }
      );
      if (response.status === 200) {
        state.deliveredOps.add(key);
        state.requestToObject.set(`${operation}:${desired.id}`, desired.id);
        recordLifecycleStage(`effect.${operation}`);
      }
      return response;
    } else if (
      operation === 'file.export' &&
      desired.kind === 'transfer' &&
      desired.want === 'run' &&
      desired.spec.operation === 'export'
    ) {
      command = { ...desired.spec, requestId: desired.id };
    } else if (
      operation === 'workspace.collect' &&
      desired.kind === 'transfer' &&
      desired.want === 'run' &&
      desired.spec.operation === 'collect'
    ) {
      command = { ...desired.spec, requestId: desired.id };
    }
    if (command) {
      state.deliveredOps.add(key);
      state.requestToObject.set(
        `${operation}:${requireString(command.requestId, `${operation} request id`)}`,
        desired.id
      );
      recordLifecycleStage(`effect.${operation}`);
      return syntheticJsonResponse(command);
    }
  }
  return noContentResponse;
}

/** Waits for one exact private Harness operation. */
async function waitForHarnessOperation(
  client: ClientHttp2Session,
  binding: string,
  sandboxBindingRef: string,
  operation: string,
  failure: () => unknown
) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    throwIfFailed(failure());
    const response = await pollHarness(client, binding, sandboxBindingRef);
    if (response.status === 200) {
      const command = parseJson(response, `${operation} command`);
      assert.equal(command.operation, operation);
      return command;
    }
    assert.equal(response.status, 204, responseFailure('Harness poll', response));
    await sleep(10);
  }
  throw new Error(`Timed out waiting for Harness ${operation}.`);
}

/** Settles the explicitly empty synthetic Sandbox workspace through the native collection wire. */
async function settleEmptyWorkspaceCollection(client: ClientHttp2Session, response: Http2Response) {
  const command = parseJson(response, 'workspace.collect command');
  assert.ok(['baseline', 'capture'].includes(command.mode));
  await settleJsonEffect(
    client,
    'workspace.collect',
    command.mode === 'baseline'
      ? {
          requestId: command.requestId,
          outcome: 'baseline',
          head: {
            tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
            manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
          },
        }
      : { requestId: command.requestId, outcome: 'no_new_head', unstable: false }
  );
  return command.mode;
}

/** Projects both original bridge bindings onto the private Harness poll, as NanoHost does. */
async function pollHarness(client: ClientHttp2Session, binding: string, sandboxBindingRef: string) {
  const response = await requestHttp2(
    client,
    'POST',
    '/worker-control/harness/poll',
    JSON.stringify({
      report: {
        contract: 'openkit-worker-v2',
        adapters: [{ kind: 'codex', nativeVersion: '0.169.0', features: ['turn.steer'] }],
      },
      schemaVersion: 2,
    }),
    {
      'content-type': 'application/json',
      [integrationHeader]: binding,
      'x-openkit-sandbox-binding': sandboxBindingRef,
    }
  );
  if (response.status === 200)
    recordLifecycleStage(`harness.${parseJson(response, 'Harness command').operation}`);
  return response;
}

/** Settles one private Harness command. */
async function settleHarness(
  client: ClientHttp2Session,
  binding: string,
  sandboxBindingRef: string,
  command: EffectCommand,
  body: object
) {
  const response = await requestHttp2(
    client,
    'POST',
    '/worker-control/harness/result',
    JSON.stringify({
      body,
      disposition: 'succeeded',
      harnessInstanceId: command.harnessInstanceId,
      operationId: command.operationId,
      schemaVersion: 2,
      sequence: command.sequence,
    }),
    {
      'content-type': 'application/json',
      [integrationHeader]: binding,
      'x-openkit-sandbox-binding': sandboxBindingRef,
    }
  );
  assert.equal(response.status, 204, responseFailure('Harness result', response));
}

/** Adapts SDK fetch calls onto the already-admitted native HTTP/2 connection. */
function h2Fetch(client: ClientHttp2Session): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const body = ['GET', 'HEAD'].includes(request.method)
      ? Buffer.alloc(0)
      : Buffer.from(await request.arrayBuffer());
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name] = value;
    });
    const response = await requestHttp2(
      client,
      request.method,
      new URL(request.url).pathname,
      body,
      headers
    );
    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      if (!name.startsWith(':') && value !== undefined) {
        responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : String(value));
      }
    }
    return new Response(
      response.bodyBytes.byteLength === 0 ? null : new Uint8Array(response.bodyBytes),
      {
        headers: responseHeaders,
        status: response.status,
      }
    );
  };
}

function lifecycleH2Stage(path: string): string | null {
  const stages: Record<string, string> = {
    '/api/nanohost/transport/session/admit': 'nanohost.session.admit',
    '/api/nanohost/transport/session/readiness': 'nanohost.session.readiness',
    '/capabilities/mcp/echo': 'worker.mcp.echo',
    '/capabilities/mcp/openkit-work': 'worker.mcp.openkit-work',
    '/inference/v1/chat/completions': 'worker.inference',
    '/worker-control/events/append': 'worker.event-append',
    '/worker-control/final-status': 'worker.final-status',
    '/worker-control/heartbeat': 'worker.heartbeat',
  };
  return Object.hasOwn(stages, path) ? stages[path]! : null;
}

/** Sends one bounded request over the dedicated native HTTP/2 listener. */
function requestHttp2(
  client: ClientHttp2Session,
  method: string,
  path: string,
  body: string | Buffer = '',
  headers: Record<string, string> = {}
): Promise<Http2Response> {
  return new Promise<Http2Response>((resolveRequest, rejectRequest) => {
    const request = client.request({ ':method': method, ':path': path, ...headers });
    const chunks: Buffer[] = [];
    let responseHeaders: IncomingHttpHeaders = {};
    let status = 0;
    request.setTimeout(10_000, () =>
      request.destroy(new Error(`HTTP/2 request timed out: ${path}`))
    );
    request.on('response', (received) => {
      responseHeaders = received;
      status = Number(received[':status']);
    });
    request.on('error', rejectRequest);
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const bodyBytes = Buffer.concat(chunks);
      const stage = lifecycleH2Stage(path);
      if (stage) recordLifecycleStage(stage);
      resolveRequest({
        body: bodyBytes.toString('utf8'),
        bodyBytes,
        headers: responseHeaders,
        status,
      });
    });
    request.end(body);
  });
}

/** Returns selected keys from a JSON response. */
function pickJson(response: Http2Response, keys: string[]) {
  const value = parseJson(response, 'JSON response') as unknown as Record<string, unknown>;
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

/** Parses one JSON response object. */
function parseJson(response: Http2Response, label: string): EffectCommand {
  try {
    const value = JSON.parse(response.body);
    assert.ok(value && typeof value === 'object' && !Array.isArray(value));
    return value;
  } catch {
    throw new Error(`${label} was not a JSON object.`);
  }
}

/** Reads one required HTTP/2 response header. */
function header(response: Http2Response, name: string) {
  return requireString(response.headers[name], `Response header ${name}`);
}

/** Reads one required nonempty string. */
function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} is missing.`);
  return value;
}

/** Formats a bounded private-route failure. */
function responseFailure(label: string, response: Http2Response) {
  const diagnostic = response.status === 409 ? /^({.*})$/.exec(response.body)?.[1] : undefined;
  const message = diagnostic ? (JSON.parse(diagnostic) as { message?: string }).message : undefined;
  return `${label} returned ${response.status}.${message === 'Control database writer operation failed.' ? ` ${message}` : ''}`;
}

/** Propagates a public command failure without reading private process state. */
function throwIfFailed(failure: unknown) {
  if (failure) throw failure;
}

/** Waits for the real transport connection under the original finite deadline. */
async function waitForH2Connect(client: ClientHttp2Session) {
  await Promise.race([
    new Promise<void>((resolveConnect, rejectConnect) => {
      client.once('connect', resolveConnect);
      client.once('error', rejectConnect);
    }),
    sleep(10_000).then(() => {
      throw new Error('Timed out connecting to the NanoHost HTTP/2 listener.');
    }),
  ]);
}

/** Proves the disposable native listener no longer accepts TCP connections. */
async function assertPortClosed(port: number) {
  await new Promise<void>((resolveClosed, rejectOpen) => {
    const socket = connectTcp({ host: '127.0.0.1', port });
    socket.setTimeout(2_000);
    socket.once('connect', () => {
      socket.destroy();
      rejectOpen(new Error(`NanoHost listener ${port} remained open after shutdown.`));
    });
    socket.once('error', (error) => {
      if (error instanceof Error && 'code' in error && error.code === 'ECONNREFUSED') {
        resolveClosed();
        return;
      }
      rejectOpen(error);
    });
    socket.once('timeout', () => {
      socket.destroy();
      rejectOpen(new Error(`NanoHost listener ${port} closure probe timed out.`));
    });
  });
}

/** Finds one available localhost TCP port. */
function findOpenPort() {
  return new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => rejectPort(new Error('Could not allocate a TCP port.')));
        return;
      }
      server.close(() => resolvePort(address.port));
    });
  });
}

/** Writes one formatted JSON configuration file. */
function writeJson(path: string, value: object) {
  return writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Resolves after a short polling delay. */
function sleep(ms: number) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
