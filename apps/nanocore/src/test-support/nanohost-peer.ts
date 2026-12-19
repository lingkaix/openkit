/**
 * Host and Sandbox seam: one physical NanoHost peer per HTTP/2 connection to the App's production transport routes.
 *
 * The peer plays only the outside participant. It sends admission, Ready, complete inventories with its own
 * sequence, Harness polls and results, and disconnects. It never reads Core to choose what to send, never invents
 * statuses and never decides retry, deduplication, fencing or settlement: the case chooses each outside fact.
 * Only a successful Ready on a connection establishes a ready RuntimeTarget and its registered session slot.
 */

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import {
  type ClientHttp2Session,
  connect,
  createServer,
  type IncomingHttpHeaders,
  type IncomingHttpStatusHeader,
} from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import {
  type HostDesiredObject,
  type HostDesiredSet,
  HostDesiredSetSchema,
  type HostInventoryHealth,
  HostObjectInventorySchema,
  type HostObjectStatus,
  NANOHOST_OBJECT_BYTE_PATHS,
} from '@openkit/worker-protocol';
import { onTestFinished } from 'vitest';
import { createOpenKitAccessTokenSecret } from '../auth/access-token.js';
import transportRevision from '../auth/nanohost-transport-revision.json' with { type: 'json' };
import { enrollNanoHostTransportIdentity } from '../auth/nanohost-transport-token-store.js';
import { readDataRootDeploymentId } from '../storage/db.js';
import { testNanoHostReadiness } from './nanohost-readiness.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from './stock-nanohost-peer.js';

/** The authored NanoHost identity of one fixture Data Root, as an operator writes it in server configuration. */
export function testNanoHostConfig(
  dataRoot: string,
  identityId = 'nanohost-test'
): OpenKitNanoHostConfig & { readonly deploymentId: string } {
  const slots = mkdtempSync(join(tmpdir(), 'openkit-nanohost-slots-'));
  onTestFinished(() => rmSync(slots, { recursive: true, force: true }));
  return {
    bind: { host: '127.0.0.1', port: 4318 },
    credentialRef: 'nanohost-transport:test',
    credentialSlots: {
      A: { secretPath: join(slots, 'A.token'), companionPath: join(slots, 'A.meta') },
      B: { secretPath: join(slots, 'B.token'), companionPath: join(slots, 'B.meta') },
    },
    deploymentId: readDataRootDeploymentId(dataRoot),
    identityId,
    rendezvousUrl: 'https://nanohost.test',
  };
}

/**
 * Enrolls the configured identity and its first transport Token through the production native owner.
 * @returns The bearer secret the outside Host presents at admission. It stays inside the case.
 */
export async function enrollTestNanoHost(
  storage: Parameters<typeof enrollNanoHostTransportIdentity>[0],
  config: Pick<OpenKitNanoHostConfig, 'identityId'> & { readonly deploymentId: string },
  responsibleServerAdminActorId: string
): Promise<string> {
  const { secret } = await enrollNanoHostTransportIdentity(storage, {
    deploymentId: config.deploymentId,
    ownerNanoHostIdentityId: config.identityId,
    responsibleServerAdminActorId,
    expiresAt: '2999-01-01T00:00:00.000Z',
    tokenId: allocateEntityId('nhtok'),
    secret: createOpenKitAccessTokenSecret(),
  });
  return secret;
}

/** A loopback cleartext HTTP/2 listener serving one App's production fetch, as the NanoHost rendezvous does. */
export interface TestNanoHostTransport {
  readonly origin: string;
  close(): Promise<void>;
}

/** Serves `app.fetch` on loopback HTTP/2 until the case finishes. Every peer connection is a real H2 session. */
export async function serveTestNanoHostTransport(app: {
  fetch(request: Request, env?: unknown): Response | Promise<Response>;
}): Promise<TestNanoHostTransport> {
  const listener = getRequestListener(app.fetch);
  const server = createServer((request, response) => {
    void listener(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing NanoHost loopback address.');
  let closed: Promise<void> | undefined;
  const close = () => {
    closed ??= new Promise<void>((resolve) => {
      for (const client of liveClients) client.destroy();
      server.close(() => resolve());
    });
    return closed;
  };
  onTestFinished(close);
  return { origin: `http://127.0.0.1:${address.port}`, close };
}

const liveClients = new Set<ClientHttp2Session>();

/**
 * What one outside Host process retains across its connections: its physical Epoch, receipt store, readiness and
 * inventory sequences, applied desired revision and last full inventory. A Host restart is a new state.
 */
export interface TestNanoHostState {
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  readinessSequence: number;
  inventorySequence: number;
  appliedRevision: number;
  readonly inventory: Map<string, HostObjectStatus>;
}

/** A fresh outside Host process with its own physical Epoch and an empty inventory. */
export function testNanoHostState(
  physicalEpoch: string = allocateEntityId('hepoch'),
  receiptStoreId: string = TEST_CREATE_RECEIPT_STORE_ID
): TestNanoHostState {
  return {
    physicalEpoch,
    receiptStoreId,
    readinessSequence: 0,
    inventorySequence: 0,
    appliedRevision: 0,
    inventory: new Map(),
  };
}

/** One HTTP response as the outside Host received it. */
export interface TestNanoHostReply {
  readonly status: number;
  readonly body: string;
}

/** One HTTP response with its raw bytes and headers, for the object byte routes. */
export interface TestNanoHostBytesReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bytes: Buffer;
}

/** One private Harness command exactly as the Host's poll received it. */
export interface TestHarnessCommand {
  readonly operation: string;
  readonly harnessInstanceId: string;
  readonly operationId: string;
  readonly sequence: number;
  readonly body: Record<string, unknown>;
}

/** Bounds one wait for an outside observation; an expired wait proves nothing about absence. */
export interface TestNanoHostWait {
  readonly timeoutMs?: number;
}

/** The two private bindings a Sandbox's Harness presents on its private Worker-control routes. */
export interface TestHarnessBindings {
  readonly integrationBindingRef: string;
  readonly sandboxBindingRef: string;
}

/** One connected outside Host. Every method sends exactly one request and returns what Core answered. */
export interface TestNanoHostConnection {
  readonly host: TestNanoHostState;
  /** The generation Core assigned at admission, or undefined before a successful admission. */
  readonly generation: number | undefined;
  /** Desired objects in the order the peer first received each object ID and want. */
  readonly received: readonly HostDesiredObject[];
  /** Number of inventory exchanges this connection sent, apart from object deliveries. */
  readonly exchanges: number;
  admit(headers?: Readonly<Record<string, string>>): Promise<TestNanoHostReply>;
  ready(census?: TestNanoHostCensus): Promise<TestNanoHostReply>;
  /** Admission and Ready as a prerequisite: any refusal throws with its status and public body. */
  open(census?: TestNanoHostCensus): Promise<number>;
  /** Sends the Host's full inventory after applying `updates`; refusal throws. */
  exchange(
    updates?: readonly HostObjectStatus[],
    health?: HostInventoryHealth
  ): Promise<HostDesiredSet>;
  /** Sends the full inventory and returns Core's raw answer, for refusal cases. */
  exchangeReply(
    updates?: readonly HostObjectStatus[],
    health?: HostInventoryHealth
  ): Promise<TestNanoHostReply>;
  /**
   * Keeps sending the Host's unchanged full inventory every `intervalMs`, as a connected Host does between its own
   * reports, until `stop` or the end of the case. A refused exchange stops the pacing and fails later waits.
   */
  pace(intervalMs?: number): { stop(): Promise<void> };
  /** The objects of the last desired set Core answered on this connection. */
  readonly desired: readonly HostDesiredObject[];
  /**
   * Sends unchanged full inventories until Core's desired set holds an object that `match` accepts and that no
   * earlier call returned with the same want; returns it. The case then reports what the Host did with it.
   */
  nextObject(
    description: string,
    match: (object: HostDesiredObject) => boolean,
    wait?: TestNanoHostWait
  ): Promise<HostDesiredObject>;
  /** Reads the bytes Core offers for one requested import through the object byte route. */
  importSource(objectId: string): Promise<TestNanoHostBytesReply>;
  /** Uploads one exported file's bytes through the object byte route. */
  exportUpload(input: {
    readonly objectId: string;
    readonly slot: string;
    readonly relativePath: string;
    readonly bytes: Buffer;
  }): Promise<TestNanoHostReply & { readonly sha256: string }>;
  harnessPoll(bindings: TestHarnessBindings, body: unknown): Promise<TestNanoHostReply>;
  harnessResult(bindings: TestHarnessBindings, body: unknown): Promise<TestNanoHostReply>;
  /** Polls the private Harness route until Core dispatches a command on these bindings; any refusal throws. */
  nextHarnessCommand(
    bindings: TestHarnessBindings,
    pollBody: unknown,
    wait?: TestNanoHostWait
  ): Promise<TestHarnessCommand>;
  /** Posts the Host's result for one received Harness command; any refusal throws. */
  settleHarness(
    bindings: TestHarnessBindings,
    command: TestHarnessCommand,
    body: Record<string, unknown>,
    disposition?: 'succeeded' | 'failed'
  ): Promise<void>;
  post(
    path: string,
    body: unknown,
    headers?: Readonly<Record<string, string>>
  ): Promise<TestNanoHostReply>;
  /** Closes the socket; the App observes the physical session close. */
  disconnect(): Promise<void>;
}

/** The Host's own census of live Sandboxes and mounts reported with Ready. */
export interface TestNanoHostCensus {
  readonly liveSandboxes: readonly string[];
  readonly liveMounts: readonly string[];
}

const HEALTHY: HostInventoryHealth = { status: 'healthy', ownerReviewLagMs: 0 };

/**
 * Opens one physical HTTP/2 connection from the outside Host to the served App.
 * @param input.secret The enrolled transport bearer the Host presents at admission.
 * @param input.host The outside Host process; reuse it to reconnect within the same physical Epoch.
 */
export async function connectTestNanoHost(input: {
  readonly transport: Pick<TestNanoHostTransport, 'origin'>;
  readonly secret: string;
  readonly host?: TestNanoHostState;
}): Promise<TestNanoHostConnection> {
  const host = input.host ?? testNanoHostState();
  const client = connect(input.transport.origin);
  liveClients.add(client);
  client.on('error', () => {});
  client.once('close', () => liveClients.delete(client));
  await once(client, 'connect');
  let generation: number | undefined;
  let exchanges = 0;
  const received: HostDesiredObject[] = [];
  const seen = new Set<string>();
  const taken = new Set<string>();
  let desired: readonly HostDesiredObject[] = [];

  async function request(
    path: string,
    body: string | Buffer,
    headers: Readonly<Record<string, string>> = {}
  ): Promise<TestNanoHostBytesReply> {
    const stream = client.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/json',
      ...headers,
    });
    // A stream that closes before its response (the session was destroyed) rejects instead of
    // leaving the caller and any pacing loop waiting forever.
    const response = new Promise<IncomingHttpHeaders & IncomingHttpStatusHeader>(
      (resolve, reject) => {
        stream.once('response', resolve);
        stream.once('error', reject);
        stream.once('close', () =>
          reject(new Error(`NanoHost peer stream ${path} closed before its response.`))
        );
      }
    );
    stream.end(body);
    const responseHeaders = await response;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const flat: Record<string, string> = {};
    for (const [name, value] of Object.entries(responseHeaders))
      if (value !== undefined) flat[name] = String(value);
    return {
      status: Number(responseHeaders[':status']),
      headers: flat,
      bytes: Buffer.concat(chunks),
    };
  }

  async function post(
    path: string,
    body: unknown,
    headers: Readonly<Record<string, string>> = {}
  ): Promise<TestNanoHostReply> {
    const reply = await request(
      path,
      typeof body === 'string' ? body : JSON.stringify(body),
      headers
    );
    return { status: reply.status, body: reply.bytes.toString('utf8') };
  }

  /** Repeats `attempt` every few milliseconds until it yields a value or the bounded wait expires. */
  async function within<T>(
    description: string,
    wait: TestNanoHostWait | undefined,
    attempt: () => Promise<T | undefined>
  ): Promise<T> {
    const deadline = Date.now() + (wait?.timeoutMs ?? 30_000);
    for (;;) {
      const value = await attempt();
      if (value !== undefined) return value;
      if (Date.now() > deadline)
        throw new Error(`NanoHost peer waited ${wait?.timeoutMs ?? 30_000} ms for ${description}.`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async function admit(headers: Readonly<Record<string, string>> = {}) {
    const reply = await post(
      '/api/nanohost/transport/session/admit',
      {},
      {
        authorization: `Bearer ${input.secret}`,
        'x-openkit-nanohost-transport-revision': String(transportRevision),
        ...headers,
      }
    );
    if (reply.status === 200) {
      const value = JSON.parse(reply.body) as { connectionGeneration?: unknown };
      if (typeof value.connectionGeneration === 'number') generation = value.connectionGeneration;
    }
    return reply;
  }

  async function ready(census?: TestNanoHostCensus) {
    host.readinessSequence += 1;
    return post(
      '/api/nanohost/transport/session/readiness',
      testNanoHostReadiness(host.physicalEpoch, host.readinessSequence, host.receiptStoreId, census)
    );
  }

  // One Host sends one inventory at a time; a later sequence never overtakes an earlier one on the wire.
  let exchanging: Promise<unknown> = Promise.resolve();
  function exchangeReply(
    updates: readonly HostObjectStatus[] = [],
    health: HostInventoryHealth = HEALTHY
  ): Promise<TestNanoHostReply> {
    const next = exchanging.then(() => exchangeOnce(updates, health));
    exchanging = next.catch(() => undefined);
    return next;
  }

  async function exchangeOnce(updates: readonly HostObjectStatus[], health: HostInventoryHealth) {
    if (generation === undefined) throw new Error('NanoHost peer exchange before admission.');
    for (const status of updates) host.inventory.set(status.id, status);
    host.inventorySequence += 1;
    exchanges += 1;
    const inventory = HostObjectInventorySchema.parse({
      schemaVersion: 1,
      session: {
        physicalEpoch: host.physicalEpoch,
        connectionGeneration: generation,
        receiptStoreId: host.receiptStoreId,
      },
      seq: host.inventorySequence,
      appliedRevision: host.appliedRevision,
      health,
      objects: [...host.inventory.values()],
    });
    const reply = await post('/api/nanohost/transport/objects/exchange', inventory);
    if (reply.status === 200) {
      const answered = HostDesiredSetSchema.parse(JSON.parse(reply.body));
      host.appliedRevision = answered.revision;
      desired = answered.objects;
      for (const object of answered.objects) {
        const key = `${object.id}\u0000${object.want}`;
        if (seen.has(key)) continue;
        seen.add(key);
        received.push(object);
      }
      // The Host holds each object it received as queued until the case reports what it did, and forgets an
      // object once Core stops naming it or names it forgotten.
      const named = new Set(
        answered.objects.filter((object) => object.want !== 'forget').map((object) => object.id)
      );
      for (const id of [...host.inventory.keys()]) if (!named.has(id)) host.inventory.delete(id);
      for (const object of answered.objects)
        if (object.want === 'run' && !host.inventory.has(object.id))
          host.inventory.set(object.id, {
            id: object.id,
            kind: object.kind,
            phase: 'queued',
            waitsFor: [],
          });
    }
    return reply;
  }

  let paced: { stopped: boolean; failure?: Error; done: Promise<void> } | undefined;
  function pacedFailure() {
    if (paced?.failure) throw paced.failure;
  }

  const harness =
    (path: string) =>
    (bindings: TestHarnessBindings, body: unknown): Promise<TestNanoHostReply> =>
      post(path, body, {
        'x-openkit-integration-binding': bindings.integrationBindingRef,
        'x-openkit-sandbox-binding': bindings.sandboxBindingRef,
      });
  const harnessPoll = harness('/worker-control/harness/poll');
  const harnessResult = harness('/worker-control/harness/result');

  async function exchangeOrThrow(
    updates?: readonly HostObjectStatus[],
    health?: HostInventoryHealth
  ): Promise<HostDesiredSet> {
    const reply = await exchangeReply(updates, health);
    if (reply.status !== 200)
      throw new Error(`NanoHost exchange refused ${reply.status}: ${reply.body}`);
    return HostDesiredSetSchema.parse(JSON.parse(reply.body));
  }

  return {
    host,
    get generation() {
      return generation;
    },
    received,
    get exchanges() {
      return exchanges;
    },
    admit,
    ready,
    async open(census) {
      const admitted = await admit();
      if (admitted.status !== 200 || generation === undefined)
        throw new Error(`NanoHost admission refused ${admitted.status}: ${admitted.body}`);
      const readiness = await ready(census);
      if (readiness.status !== 204)
        throw new Error(`NanoHost Ready refused ${readiness.status}: ${readiness.body}`);
      return generation;
    },
    exchange: exchangeOrThrow,
    exchangeReply,
    get desired() {
      return desired;
    },
    pace(intervalMs = 20) {
      if (paced && !paced.stopped)
        throw new Error('NanoHost peer is already pacing its exchanges.');
      const state: NonNullable<typeof paced> = { stopped: false, done: Promise.resolve() };
      state.done = (async () => {
        while (!state.stopped && !client.destroyed) {
          const reply = await exchangeReply().catch((error: unknown) => ({
            status: 0,
            body: String(error),
          }));
          if (state.stopped) return;
          if (reply.status !== 200) {
            state.failure = new Error(
              `NanoHost paced exchange refused ${reply.status}: ${reply.body}`
            );
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, intervalMs));
        }
      })();
      paced = state;
      const stop = async () => {
        state.stopped = true;
        await state.done;
      };
      onTestFinished(stop);
      return { stop };
    },
    nextObject(description, match, wait) {
      return within(description, wait, async () => {
        pacedFailure();
        await exchangeOrThrow();
        const found = desired.find(
          (object) => match(object) && !taken.has(`${object.id}\u0000${object.want}`)
        );
        if (found) taken.add(`${found.id}\u0000${found.want}`);
        return found;
      });
    },
    async importSource(objectId) {
      return request(NANOHOST_OBJECT_BYTE_PATHS.importSource, JSON.stringify({ objectId }));
    },
    async exportUpload(input) {
      const sha256 = `sha256:${createHash('sha256').update(input.bytes).digest('hex')}`;
      const reply = await request(NANOHOST_OBJECT_BYTE_PATHS.exportUpload, input.bytes, {
        'content-length': String(input.bytes.byteLength),
        'content-type': 'application/octet-stream',
        'x-openkit-byte-length': String(input.bytes.byteLength),
        'x-openkit-object-id': input.objectId,
        'x-openkit-relative-path': input.relativePath,
        'x-openkit-request-id': input.objectId,
        'x-openkit-sha256': sha256,
        'x-openkit-slot': input.slot,
      });
      return { status: reply.status, body: reply.bytes.toString('utf8'), sha256 };
    },
    harnessPoll,
    harnessResult,
    nextHarnessCommand(bindings, pollBody, wait) {
      return within(`a Harness command on ${bindings.sandboxBindingRef}`, wait, async () => {
        pacedFailure();
        const reply = await harnessPoll(bindings, pollBody);
        if (reply.status === 204) return undefined;
        if (reply.status !== 200)
          throw new Error(`Harness poll refused ${reply.status}: ${reply.body}`);
        return JSON.parse(reply.body) as TestHarnessCommand;
      });
    },
    async settleHarness(bindings, command, body, disposition = 'succeeded') {
      const reply = await harnessResult(bindings, {
        body,
        disposition,
        harnessInstanceId: command.harnessInstanceId,
        operationId: command.operationId,
        schemaVersion: 2,
        sequence: command.sequence,
      });
      if (reply.status !== 204)
        throw new Error(
          `Harness ${command.operation} result refused ${reply.status}: ${reply.body}`
        );
    },
    post,
    async disconnect() {
      if (paced) paced.stopped = true;
      if (client.destroyed) return;
      const closed = once(client, 'close');
      client.destroy();
      await closed;
    },
  };
}
