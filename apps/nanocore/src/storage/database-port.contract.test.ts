// Contract: docs/core/module-map.json P03 and docs/core/fault-tolerance.md Invariants.
// An interruption after posting proves neither success nor refusal and permits no automatic replay.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { hashOpenKitAccessTokenSecret } from '../auth/access-token.js';
import {
  createOpenKitAccessTokenRecord,
  getOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestCoreDb } from '../test-support/store.js';
import {
  type DatabasePort,
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { ensureLayout } from './fs-layout.js';
import { nativeProductScope } from './workspace-file-records.js';

const interception = vi.hoisted(() => ({ gate: undefined as Int32Array | undefined }));

// Use the native worker entry and the reply gate from control-store-worker-client.test.ts.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        if (interception.gate === undefined) {
          super(filename, options);
          return;
        }
        const prelude = `
          const { parentPort, workerData } = require('node:worker_threads');
          const { gate } = workerData;
          const post = parentPort.postMessage.bind(parentPort);
          parentPort.postMessage = function (message, ...args) {
            const reply = message && message.kind === 'core-write-reply' ? message.reply : message;
            if (reply.status === 'ok' && reply.operation === 'access-token-verification' &&
                Atomics.compareExchange(gate, 0, 0, 1) === 0) {
              Atomics.wait(gate, 1, 0);
            }
            return post(message, ...args);
          };
        `;
        const entry = options?.eval
          ? String(filename)
          : `import(${JSON.stringify(String(filename))});`;
        super(prelude + entry, {
          ...options,
          eval: true,
          workerData: { gate: interception.gate },
        });
      }
    },
  };
});

afterEach(() => {
  interception.gate = undefined;
  vi.restoreAllMocks();
});

async function openPort() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-p03-'));
  onTestFinished(() => rmSync(dataRoot, { recursive: true, force: true }));
  ensureLayout(dataRoot);
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(async () => {
    try {
      await shutdownControlStoreWorkerClient();
    } finally {
      coreDb.sqlite.close();
    }
  });
  const issued = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: ensureLocalUser(coreDb),
    scope: 'server-admin',
    workspaceIds: [],
    now: new Date('2026-07-06T00:00:00.000Z'),
    expiresAt: '2026-07-07T00:00:00.000Z',
  });
  const input = {
    tokenId: issued.tokenId,
    expectedHash: hashOpenKitAccessTokenSecret(issued.secret),
    now: '2026-07-06T00:01:00.000Z',
    channel: 'test',
    source: 'database-port contract',
  };
  const scope = nativeProductScope(dataRoot, { kind: 'server' });
  const database = `core:${scope.path}`;
  const client = getControlStoreWorkerClient();
  await client.open({
    database,
    path: scope.path,
    dataRoot,
    create: false,
    initialize: 'core',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  const writer: DatabasePort = {
    verifyAccessToken: client.accessTokenVerification.bind(client, database),
  };
  return {
    writer,
    input,
    readRecord: () => getOpenKitAccessTokenRecord(coreDb, issued.tokenId),
    original: issued.record,
    verified: {
      ...issued.record,
      lastUsedAt: input.now,
      lastUsedChannel: input.channel,
      lastUsedSource: input.source,
    },
  };
}

it('refuses before posting when the writer has shut down and leaves the token unchanged', async () => {
  const { writer, input, readRecord, original } = await openPort();
  await shutdownControlStoreWorkerClient();
  const posted = vi.spyOn(Worker.prototype, 'postMessage');

  const verification = writer.verifyAccessToken(input, false);
  await expect(verification).rejects.toBeInstanceOf(ControlStoreWorkerError);
  await expect(verification).rejects.toMatchObject({ commit: 'not-committed' });
  expect(posted).not.toHaveBeenCalled();
  expect(readRecord()).toEqual(original);
});

it('reports unknown without replay when the native host dies before delivering its acknowledgement', async () => {
  const gate = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
  interception.gate = gate;
  const { writer, input, readRecord, verified } = await openPort();
  const posted = vi.spyOn(Worker.prototype, 'postMessage');
  const verification = writer.verifyAccessToken(input, false).then(
    (value) => ({ state: 'resolved' as const, value }),
    (error: unknown) => ({ state: 'rejected' as const, error })
  );

  try {
    await vi.waitFor(() => expect(Atomics.load(gate, 0)).toBe(1), { timeout: 5_000 });
    const index = posted.mock.calls.findIndex(
      ([request]) => request.operation === 'access-token-verification'
    );
    const host = posted.mock.contexts[index];
    if (!(host instanceof Worker)) throw new Error('Verification was not posted to a native host.');
    // The token use is already durable, but the reply has not reached Main.
    expect(readRecord()).toEqual(verified);
    await host.terminate();
  } finally {
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1);
  }

  const outcome = await verification;
  expect(outcome.state).toBe('rejected');
  if (outcome.state !== 'rejected') throw new Error('Expected the lost acknowledgement to reject.');
  expect(outcome.error).toBeInstanceOf(ControlStoreWorkerError);
  expect(outcome.error).toMatchObject({ commit: 'unknown' });
  await shutdownControlStoreWorkerClient();
  expect(
    posted.mock.calls.filter(([request]) => request.operation === 'access-token-verification')
  ).toHaveLength(1);
  expect(readRecord()).toEqual(verified);
});

it('returns the verified token record when the acknowledgement is delivered', async () => {
  const { writer, input, readRecord, verified } = await openPort();

  await expect(writer.verifyAccessToken(input, false)).resolves.toEqual(verified);
  expect(readRecord()).toEqual(verified);
});
