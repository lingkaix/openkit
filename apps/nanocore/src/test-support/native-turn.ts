/**
 * Turn seam: one real Task admission on the production App, with outside completion by the connected Host.
 *
 * The App is `createApp` with its own configured Worker runtime and production NanoHost dispatch; nothing replaces
 * an owner. The case supplies the actor, request, input and every outside fact: which objects the Host ran, what
 * the Harness answered, and what the Worker reported. The real owners decide admission, launch, settlement and
 * cleanup. Preparation goes through `worker-environment.prepare` and `worker-environment.activate`, the Task
 * through `task.start`, and the published outcome is read through `turn.read`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import type { HostDesiredObject, HostObjectStatus } from '@openkit/worker-protocol';
import { onTestFinished } from 'vitest';
import { createApp } from '../app.js';
import { ensureLocalUser } from '../auth/identity.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { ensureUserQuickChatWorkspace } from '../workspace-membership.js';
import { openAdmittedTestNanoHost } from './admitted-nanohost.js';
import { createTestAgentSetup, createTestGatewayConfig } from './agent-environment.js';
import {
  connectTestNanoHost,
  enrollTestNanoHost,
  serveTestNanoHostTransport,
  type TestHarnessBindings,
  type TestHarnessCommand,
  type TestNanoHostConnection,
  type TestNanoHostTransport,
  testNanoHostConfig,
} from './nanohost-peer.js';
import { invoke } from './operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from './release-identity.js';
import { stockCreateReceipt } from './stock-nanohost-peer.js';
import { createTestCoreDb, disposeTestStore } from './store.js';

const AGENT_FILE_ID = 'agents/codex.agent.jsonc';
const PROVIDER_ID = 'agent-openrouter';
const PROVIDER_MODEL = 'openai/gpt-5.2';

/** One local App with its authored configuration, served to one connected, ready and paced outside Host. */
export interface TestTaskApp {
  readonly app: ReturnType<typeof createApp>;
  readonly coreDb: ReturnType<typeof createTestCoreDb>;
  readonly dataRoot: string;
  readonly localUserId: string;
  readonly agentId: string;
  /** The local owner's private Administration Thread, where preparation runs. */
  readonly administrationThreadId: string;
  readonly host: TestNanoHostConnection;
  /** The served NanoHost transport and the enrolled secret, so a case can connect a restarted Host. */
  readonly transport: TestNanoHostTransport;
  readonly secret: string;
}

/** What a case may choose about the App it opens. Omitted members take the ordinary fixture's choice. */
export interface TestTaskAppOptions {
  /** The authored agent: the ordinary one requires no capability. */
  readonly agent?: Parameters<typeof createTestAgentSetup>[0];
}

/**
 * Opens a disposable root with the local owner, the authored agent, Gateway and provider configuration, and the
 * NanoHost identity, then serves the App and connects one Host that becomes ready and keeps exchanging.
 */
export async function openTestTaskApp(options: TestTaskAppOptions = {}): Promise<TestTaskApp> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-task-app-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const localUserId = await ensureLocalUser(coreDb);
  const storage = await openAdmittedTestNanoHost(coreDb);
  const nanohost = testNanoHostConfig(dataRoot);
  const setup = createTestAgentSetup({ requiredCapabilities: [], ...options.agent });
  const write = (relative: string, value: unknown) => {
    const path = join(dataRoot, 'config', relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  };
  write('server.jsonc', {
    schemaVersion: 1,
    mode: 'local',
    nanohost,
    defaults: { defaultAgentId: setup.manifest.id },
  });
  write(AGENT_FILE_ID, setup.manifest);
  write('gateway.jsonc', createTestGatewayConfig());
  write(`providers/${PROVIDER_ID}.provider.jsonc`, {
    schemaVersion: 1,
    id: PROVIDER_ID,
    displayName: 'Task fixture provider',
    kind: 'local',
    defaultModel: PROVIDER_MODEL,
    models: [PROVIDER_MODEL],
  });
  const store = new FsStore({ dataRoot });
  await ensureUserQuickChatWorkspace({ coreDb, store, userId: localUserId });
  // The Administration Thread is outside every Task claim; the storage owner creates it as the product does.
  const privateWorkspace = await store.ensureQuickChatWorkspace(localUserId);
  const administrationThread = await store.createThread(
    privateWorkspace.id,
    'Administration',
    allocateEntityId('th'),
    'administration',
    { privateOwnerUserId: localUserId, visibility: 'private' }
  );
  const app = createApp({
    coreDb,
    dataRoot,
    store,
    mode: 'local',
    nanoHostStorage: storage,
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    runtimeConfigManager: createRuntimeConfigManager({ dataRoot }),
  });
  const transport = await serveTestNanoHostTransport(app);
  const secret = await enrollTestNanoHost(storage.value, nanohost, localUserId);
  const host = await connectTestNanoHost({ transport, secret });
  await host.open();
  host.pace();
  return {
    app,
    coreDb,
    dataRoot,
    localUserId,
    agentId: setup.manifest.id,
    administrationThreadId: administrationThread.id,
    host,
    transport,
    secret,
  };
}

/** The image facts one outside Host reports for the fixture agent's image. */
export interface TestWorkerImage {
  readonly digest: string;
}

/** The Worker image the outside Host reports for the fixture agent. */
export const TEST_WORKER_IMAGE: TestWorkerImage = { digest: `sha256:${'d'.repeat(64)}` };

/** A Workspace and Thread created through their public operations by the local owner. */
export async function createTestTaskThread(fixture: TestTaskApp, name = 'Task case') {
  const workspace = await invoke(fixture.app, 'workspace.create', {
    requestId: randomUUID(),
    name,
  });
  const thread = await invoke(fixture.app, 'thread.create', {
    requestId: randomUUID(),
    workspaceId: workspace.id,
    name: `${name} Thread`,
    visibility: 'workspace',
  });
  return { workspaceId: workspace.id, threadId: thread.id };
}

/** A plain Worker image as the Host inspected it: empty defaults, one Linux platform, the Worker storage layout. */
export function testImageInspected(objectId: string, image: TestWorkerImage): HostObjectStatus {
  return {
    id: objectId,
    kind: 'image',
    phase: 'succeeded',
    attempt: 1,
    result: {
      requestId: objectId,
      digest: image.digest,
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      environmentDefaults: {
        defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
        values: {},
      },
      platform: { architecture: 'amd64', os: 'linux' },
      storageLayout: {
        family: 'openkit-worker',
        uid: 1000,
        gid: 1000,
        version: '1',
        workingDirectory: '/workspace',
        targets: [{ target: '/openkit/threads' }, { target: '/sandbox' }, { target: '/workspace' }],
      },
    },
  };
}

/** The Host's answer to one image object: an acquire yields the digest, an inspect yields the inspection. */
function imageAnswered(object: HostDesiredObject, image: TestWorkerImage): HostObjectStatus {
  if (object.kind !== 'image') throw new Error(`Object ${object.id} is not an image.`);
  return object.spec.operation === 'inspect'
    ? testImageInspected(object.id, image)
    : {
        id: object.id,
        kind: 'image',
        phase: 'succeeded',
        attempt: 1,
        result: { requestId: object.id, digest: image.digest },
      };
}

const isImage = (operation: 'acquire' | 'inspect') => (object: HostDesiredObject) =>
  object.kind === 'image' && object.want === 'run' && object.spec.operation === operation;

/**
 * Prepares and activates the fixture agent's Worker environment as the local administrator, with the Host
 * acquiring and inspecting `image` each time Core asks. Returns the activation result.
 */
export async function prepareTestWorkerEnvironment(
  fixture: TestTaskApp,
  image: TestWorkerImage
): Promise<OperationOutput<'worker-environment.activate'>> {
  const { app, host } = fixture;
  const content = readFileSync(join(fixture.dataRoot, 'config', AGENT_FILE_ID), 'utf8');
  const declaration = (
    JSON.parse(content) as {
      runtime: { image: OperationInput<'worker-environment.prepare'>['declaration'] };
    }
  ).runtime.image;
  const handle = await invoke(app, 'worker-environment.prepare', {
    requestId: randomUUID(),
    administrationThreadId: fixture.administrationThreadId,
    configuration: {
      expectedRevision: `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`,
      fileId: AGENT_FILE_ID,
    },
    declaration,
    replaceNow: null,
    target: { agentId: fixture.agentId, kind: 'agent' },
  });
  for (const operation of ['acquire', 'inspect'] as const)
    await host.exchange([
      imageAnswered(await host.nextObject(`image ${operation}`, isImage(operation)), image),
    ]);
  const prepared = await within('the resolved preparation', async () => {
    const { preparation, error } = await invoke(app, 'turn.read', {
      workspaceId: handle.workspaceId,
      threadId: fixture.administrationThreadId,
      turnId: handle.turnId,
    });
    if (preparation?.state === 'resolved') return preparation.result;
    if (preparation && preparation.state !== 'pending')
      throw new Error(`Preparation ended ${preparation.state}: ${JSON.stringify(error)}`);
    return undefined;
  });
  const activation = invoke(app, 'worker-environment.activate', {
    requestId: randomUUID(),
    affectedStorage: prepared.affectedStorage,
    configuration: prepared.configuration,
    confirmation: prepared.activationConfirmation,
    replaceNow: prepared.replaceNow,
    resolvedCandidate: prepared.resolvedCandidate,
    target: prepared.target,
  });
  // Activation inspects the image again before it pins the configuration.
  await host.exchange([
    imageAnswered(await host.nextObject('image inspect', isImage('inspect')), image),
  ]);
  return activation;
}

/** What the Host retained about one Sandbox Turn: the imported AEP, the Worker lineage and the Harness bindings. */
export interface TestSandboxTurn {
  readonly aep: { readonly snapshotId: string; readonly scope: Record<string, unknown> };
  readonly lineage: Readonly<Record<string, unknown>>;
  readonly bindings: TestHarnessBindings;
  readonly workerControlToken: string;
  /** The bytes of every file the Host imported into the Sandbox, keyed by `slot/relativePath`. */
  readonly imports: ReadonlyMap<string, Buffer>;
  /** Posts one Worker-control request with the Turn's token, as the Worker inside the Sandbox does. */
  workerControl(path: string, body: unknown): Promise<{ status: number; body: string }>;
}

/** The outside facts a case chooses for one Sandbox Turn. Omitted members take the ordinary Worker's answer. */
export interface TestSandboxScript {
  readonly image: TestWorkerImage;
  /** Runs inside the Sandbox after `turn.start` is accepted; by default the Worker reports a completed final. */
  readonly worker?: (turn: TestSandboxTurn) => Promise<void>;
  /** Bytes of one exported file; by default the terminal transcript holds the final event and others are empty. */
  readonly exportBytes?: (relativePath: string, turn: TestSandboxTurn | undefined) => Buffer | null;
}

const TERMINAL = { evidenceManifestDigests: {}, status: 'completed', stopReason: 'completed' };

/** The ordinary Worker: one starting heartbeat, then the completed final status. */
export async function completeTestWorker(turn: TestSandboxTurn): Promise<void> {
  const heartbeat = await turn.workerControl('/worker-control/heartbeat', {
    body: {
      message: null,
      processKeyHash: createHash('sha256').update('test-worker').digest('base64url'),
      status: 'starting',
    },
    lineage: turn.lineage,
    operation: 'heartbeat',
    schemaVersion: 2,
    sequence: 0,
  });
  if (heartbeat.status !== 200)
    throw new Error(`Worker heartbeat refused ${heartbeat.status}: ${heartbeat.body}`);
  const final = await turn.workerControl('/worker-control/final-status', {
    body: TERMINAL,
    lineage: turn.lineage,
    operation: 'final_status',
    schemaVersion: 2,
    sequence: 1,
  });
  if (final.status !== 200)
    throw new Error(`Worker final status refused ${final.status}: ${final.body}`);
}

/** The ordinary terminal transcript: the final event of the completed Turn. */
function completedTranscript(
  relativePath: string,
  turn: TestSandboxTurn | undefined
): Buffer | null {
  if (!relativePath.endsWith('events.jsonl') || !turn) return Buffer.alloc(0);
  const record = {
    kind: 'event',
    lineage: turn.lineage,
    schemaVersion: 1,
    sequence: 1,
    event: { type: 'turn.completed', data: TERMINAL },
  };
  return Buffer.from(`${JSON.stringify(record)}\n`);
}

/**
 * Plays the outside Host and the Worker for the next Sandbox Core asks for, until that Sandbox is absent: it
 * creates and opens it, imports what Core offers, collects an empty Workspace, answers the Harness and exports
 * the Turn files. Returns what the Host retained. A refusal from Core at any step throws.
 */
export async function runTestSandboxTurn(
  host: TestNanoHostConnection,
  script: TestSandboxScript
): Promise<TestSandboxTurn> {
  const epoch = host.host.physicalEpoch;
  const pollBody = { releaseIdentity: TEST_WORKER_RELEASE_IDENTITY, schemaVersion: 2 };
  const answered = new Set<string>();
  const createFacts = new Map<string, Record<string, unknown>>();
  let sandbox: { id: string; sandboxId: string } | undefined;
  let bindings: TestHarnessBindings | undefined;
  let aep: TestSandboxTurn['aep'] | undefined;
  const imports = new Map<string, Buffer>();
  let turn: TestSandboxTurn | undefined;
  let absent = false;
  const report = (status: HostObjectStatus) => host.exchange([status]);

  async function answer(object: HostDesiredObject): Promise<void> {
    if (object.kind === 'image' && object.want === 'run') {
      await report(imageAnswered(object, script.image));
    } else if (object.kind === 'sandbox' && object.want === 'run' && !createFacts.has(object.id)) {
      const spec = object.spec;
      const facts = {
        requestId: spec.createRequestId,
        ...stockCreateReceipt(
          { ...(spec.createInput ?? {}), sandboxId: spec.sandboxId, storage: spec.storage },
          epoch
        ).live,
      };
      createFacts.set(object.id, facts);
      sandbox = { id: object.id, sandboxId: spec.sandboxId };
      await report({
        id: object.id,
        kind: 'sandbox',
        phase: 'attempting',
        attempt: 1,
        step: 'bridge.open',
        startedAtMs: 0,
        deadlineMs: 0,
        facts,
      });
    } else if (object.kind === 'sandbox' && object.want === 'run') {
      bindings = {
        integrationBindingRef: object.spec.sandboxIntegrationBindingRef,
        sandboxBindingRef: object.spec.sandboxBindingRef,
      };
      await report({
        id: object.id,
        kind: 'sandbox',
        phase: 'running',
        attempt: 1,
        facts: { ...createFacts.get(object.id), bridgeOpen: true },
      });
    } else if (object.kind === 'sandbox' && object.want === 'absent') {
      await report({
        id: object.id,
        kind: 'sandbox',
        phase: 'releasing',
        attempt: 1,
        step: 'bridge.close',
        startedAtMs: 0,
        deadlineMs: 0,
      });
      await report({
        id: object.id,
        kind: 'sandbox',
        phase: 'absent',
        proof: {
          kind: 'exact_stop',
          incarnationId: object.spec.incarnationId,
          sandboxId: object.spec.sandboxId,
          originPhysicalEpoch: epoch,
          observingPhysicalEpoch: epoch,
          writerObservation: {},
        },
      });
      if (object.id === sandbox?.id) absent = true;
    } else if (object.kind === 'transfer' && object.want === 'run') {
      const spec = object.spec;
      let result: Record<string, unknown>;
      if (spec.operation === 'import') {
        const source = await host.importSource(object.id);
        if (source.status !== 200)
          throw new Error(`Import ${spec.relativePath} refused ${source.status}.`);
        imports.set(`${spec.slot}/${spec.relativePath}`, source.bytes);
        if (spec.slot === 'package-config') aep = JSON.parse(source.bytes.toString('utf8'));
        result = {
          requestId: object.id,
          byteLength: source.bytes.byteLength,
          reference: `sandbox://${spec.sandboxId}/${spec.slot}/${spec.relativePath}`,
        };
      } else if (spec.operation === 'collect') {
        result =
          spec.mode === 'baseline'
            ? {
                requestId: object.id,
                outcome: 'baseline',
                head: {
                  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
                },
              }
            : { requestId: object.id, outcome: 'no_new_head', unstable: false };
      } else {
        const bytes = (script.exportBytes ?? completedTranscript)(spec.relativePath, turn);
        if (bytes === null) {
          result = { requestId: object.id, state: 'absent' };
        } else {
          const upload = await host.exportUpload({
            objectId: object.id,
            slot: spec.slot,
            relativePath: spec.relativePath,
            bytes,
          });
          if (upload.status !== 204)
            throw new Error(`Export ${spec.relativePath} refused ${upload.status}: ${upload.body}`);
          result = {
            requestId: object.id,
            byteLength: bytes.byteLength,
            sha256: upload.sha256,
            state: 'exported',
          };
        }
      }
      await report({ id: object.id, kind: 'transfer', phase: 'succeeded', attempt: 1, result });
    }
  }

  async function harness(command: TestHarnessCommand, on: TestHarnessBindings): Promise<void> {
    const body = command.body;
    if (command.operation === 'session.open') {
      await host.settleHarness(on, command, {
        maxActiveTurns: body.maxActiveTurns,
        nativeHandleDigest: null,
        nativeHandleState: 'pending',
        state: 'open',
      });
    } else if (command.operation === 'turn.start') {
      if (!aep) throw new Error('Core started the Turn before the Host imported its AEP.');
      const token = String(body.workerControlToken);
      const scope = aep.scope;
      turn = {
        aep,
        bindings: on,
        workerControlToken: token,
        imports,
        lineage: {
          launchId: scope.launchId,
          packageSnapshotId: aep.snapshotId,
          requestId: scope.requestId,
          threadId: scope.threadId,
          turnId: scope.turnId,
          workspaceId: scope.workspaceId,
        },
        workerControl: (path, request) =>
          host.post(path, request, { authorization: `Bearer ${token}` }),
      };
      await host.settleHarness(on, command, {
        nativeHandleDigest: null,
        nativeHandleState: 'pending',
        state: 'started',
      });
      await (script.worker ?? completeTestWorker)(turn);
    } else if (command.operation === 'session.inspect') {
      await host.settleHarness(on, command, {
        childState: 'absent',
        cleanupState: 'clean',
        nativeHandleDigest: null,
        nativeHandleState: 'pending',
        state: 'open',
      });
    } else if (command.operation === 'session.close') {
      // A reusable member's close must prove its child stopped; the outside Host has stopped it.
      await host.settleHarness(on, command, {
        childState: 'absent',
        privateState: 'absent',
        state: 'closed',
      });
    } else {
      throw new Error(`The ordinary Harness has no answer for ${command.operation}.`);
    }
  }

  await within('the Sandbox Turn to end with its Sandbox absent', async () => {
    await host.exchange();
    for (const object of host.desired) {
      const key = `${object.id}\u0000${object.want}\u0000${createFacts.has(object.id)}`;
      if (answered.has(key)) continue;
      answered.add(key);
      await answer(object);
    }
    if (bindings && !absent) {
      const reply = await host.harnessPoll(bindings, pollBody);
      if (reply.status === 200) await harness(JSON.parse(reply.body), bindings);
      else if (reply.status !== 204)
        throw new Error(`Harness poll refused ${reply.status}: ${reply.body}`);
    }
    return absent ? true : undefined;
  });
  if (!turn) throw new Error('The Sandbox ended before Core started its Turn.');
  return turn;
}

type TestTurnIds = Pick<OperationInput<'turn.read'>, 'workspaceId' | 'threadId' | 'turnId'>;

/** Waits for a public Turn observation. Supply the peer only when the case drives it here. */
export function turnReaching(
  fixture: TestTaskApp,
  ids: TestTurnIds,
  done: (turn: OperationOutput<'turn.read'>) => boolean,
  host?: TestNanoHostConnection
): Promise<OperationOutput<'turn.read'>> {
  return within('the expected Turn state', async () => {
    if (host) await host.exchange();
    const turn = await invoke(fixture.app, 'turn.read', ids);
    return done(turn) ? turn : undefined;
  });
}

/** Waits for both terminal status and removal of the last desired Host object. */
export function settledTestTurn(
  fixture: TestTaskApp,
  ids: TestTurnIds,
  host: TestNanoHostConnection = fixture.host
): Promise<OperationOutput<'turn.read'>> {
  return turnReaching(
    fixture,
    ids,
    (turn) =>
      ['completed', 'failed', 'cancelled', 'interrupted'].includes(String(turn.status)) &&
      host.desired.length === 0,
    host
  );
}

async function within<T>(description: string, attempt: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await attempt();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Waited 30000 ms for ${description}.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
