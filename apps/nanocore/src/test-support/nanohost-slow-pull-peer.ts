/** Native H2 peer for NanoHost's H1 slow-pull qualification. Uses the shipping lease clock. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http2';
import { setTimeout as delay } from 'node:timers/promises';
import { getRequestListener } from '@hono/node-server';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { settlePreparedNanoHostImage } from '../app.js';
import type { AuthVariables } from '../auth/middleware.js';
import { registerNanoHostTransportAdmissionRoutes } from '../auth/nanohost-transport-admission.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import { createOpenKitAccessTokenSecret } from '../auth/nanohost-transport-token.js';
import { enrollNanoHostTransportIdentity } from '../auth/nanohost-transport-token-store.js';
import { createListenerFetches } from '../nanohost-listener.js';
import {
  createProductionNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import { createWorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import { openCoreDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { createNanoHostCoreReads } from '../storage/nanohost-core-reads.js';
import { openAdmittedTestNanoHost } from './admitted-nanohost.js';
import { ensureLocalUser } from './local-user.js';
import { TEST_WORKER_RELEASE_IDENTITY as releaseIdentity } from './release-identity.js';

// Do not leave the listener running if the test process exits abruptly.
process.stdin.on('end', () => process.exit(0));
const manifest = once(process.stdin, 'data');
const [root, digest] = process.argv.slice(2);
assert(root && digest && /^sha256:[0-9a-f]{64}$/.test(digest));
const coreDb = openCoreDb(root);
applyMigrations(coreDb);
const actor = { kind: 'user' as const, id: ensureLocalUser(coreDb) };
const nativeStorage = await openAdmittedTestNanoHost(coreDb);
const { readTarget } = createNanoHostCoreReads(nativeStorage.value.owner);
const identityId = 'nanohost-a';
const { deploymentId } = readDataRootLayoutMarker(root);
const now = new Date();
const token = await enrollNanoHostTransportIdentity(nativeStorage.value, {
  deploymentId,
  expiresAt: new Date(now.getTime() + 180_000).toISOString(),
  now,
  ownerNanoHostIdentityId: identityId,
  responsibleServerAdminActorId: actor.id,
  secret: createOpenKitAccessTokenSecret(),
  tokenId: allocateEntityId('nhtok'),
});
const app = new Hono<{ Variables: AuthVariables }>();
const sessionAuthority = createNanoHostTransportSessionAuthority();
let gated = 0;
let receiptMs: number | null = null;
let stopMs: number | null = null;
const receipt = Promise.withResolvers<string>();
const receiptId = 'd'.repeat(64);
const dispatch = createProductionNanoHostSessionDispatch({
  coreDb,
  sessionAuthority,
  // One synthetic recovery key, absent from the real Host receipt store.
  async readCreateReceiptRecovery({ currentPhysicalEpoch, budget, seen }) {
    if (!gated || !budget || seen.has(receiptId)) return { queries: [], ackRequestIds: [] };
    return {
      ackRequestIds: [],
      queries: [
        {
          requestId: receiptId,
          attemptId: allocateEntityId('attempt'),
          originPhysicalEpoch: currentPhysicalEpoch,
          sandboxId: 'sbxi_00000000-0000-7000-8000-000000000002',
          storageRef: 'storage-two',
          attachmentGeneration: 1,
          async accept() {
            receipt.resolve('unexpected-record');
          },
          async hold(status) {
            receiptMs = performance.now() - gated;
            receipt.resolve(status);
          },
        },
      ],
    };
  },
  settlePreparedImage: (request) => settlePreparedNanoHostImage(coreDb, nativeStorage, request),
});
registerNanoHostTransportAdmissionRoutes({ app, coreDb, nativeStorage, sessionAuthority });
registerNanoHostSessionSemanticRoutes({
  app,
  coreDb,
  dispatch,
  nativeStorage,
  releaseIdentity,
  nanoHostConfig: { identityId, deploymentId },
});
registerNanoHostSessionEffectRoutes({ app, dispatch });
const listener = getRequestListener(createListenerFetches(app.fetch).nanoHostFetch);
const effects = createWorkerEnvironmentRuntimeEffects(dispatch, releaseIdentity);
const emit = (data: object) => process.stdout.write(`${JSON.stringify(data)}\n`);
const ready = Promise.withResolvers<void>();
const result = Promise.withResolvers<number>();
let admissions = 0;
let commands = 0;
let results = 0;
let started = 0;
let lastPoll = 0;
let maxGapMs = 0;
let polls = 0;
let receipts = 0;
let elapsedMs = 0;
let readyAtResult: boolean | undefined;
const server = createServer((request, response) => {
  const path = request.url.slice('/api/nanohost/transport/'.length);
  const arrived = performance.now();
  if (path === 'effects/image.acquire/result') {
    results++;
    const target = readTarget(identityId);
    assert.equal(target.state, 'ready');
    readyAtResult = target.value?.ready;
  }
  response.once('finish', () => {
    const status = response.statusCode;
    if (path === 'session/readiness' && status === 204) {
      admissions++;
      ready.resolve();
    }
    if (path === 'effects/image.acquire' && status === 200) {
      commands++;
      if (!started) started = lastPoll = performance.now();
    }
    if (!started || elapsedMs || arrived < started) return;
    if (path === 'effects/image.acquire/result') {
      elapsedMs = arrived - started;
      maxGapMs = Math.max(maxGapMs, arrived - lastPoll);
      result.resolve(status);
    } else if (path === 'receipts/poll' && status < 300) {
      receipts++;
    } else if (/^effects\/[^/]+$/.test(path) && status < 300) {
      polls++;
      maxGapMs = Math.max(maxGapMs, arrived - lastPoll);
      lastPoll = Math.max(arrived, lastPoll);
    }
  });
  void listener(request, response);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert(address && typeof address !== 'string');
// This first message goes only to the Host fixture over a private pipe.
emit({ port: address.port, deploymentId, secret: token.secret });
await ready.promise;
const preparation = effects
  .prepareImage({
    actor,
    workId: allocateEntityId('tu'),
    authorize: () => true,
    candidate: {
      artifactId: allocateEntityId('ar'),
      artifactVersion: 1,
      contentDigest: `sha256:${'a'.repeat(64)}`,
    },
    image: {
      kind: 'reference',
      pullPolicy: 'if-not-present',
      ref: `ghcr.io/openkit/worker@${digest}`,
    },
  })
  .then(
    (image) => (image.imageDigest === digest ? 'prepared' : 'wrong-digest'),
    (err) => {
      result.reject(err);
      return 'rejected';
    }
  );
// Only the registry fixture can signal entry. Neither a queued command nor
// an H2 response alone proves that the Host has started the pull.
const stop = manifest
  .then(async () => {
    gated = performance.now();
    const sibling = 'sbxi_00000000-0000-7000-8000-000000000001';
    const proof = await dispatch.effect({
      kind: 'sandbox.delete',
      requestId: 'b'.repeat(64),
      beforeDelivery: () => () => {},
      input: {
        sandboxId: sibling,
        incarnationId: sibling,
        backendSessionId: sibling,
        leaseId: allocateEntityId('attempt'),
        packageSnapshotId: 'package_sibling',
      },
    });
    stopMs = performance.now() - gated;
    assert(proof && typeof proof === 'object' && 'state' in proof);
    return proof.state;
  })
  .catch(() => 'rejected');
const status = await result.promise;
const deadline = delay(2000, 'pending');
const [outcome, stopOutcome, receiptOutcome] = await Promise.all([
  Promise.race([preparation, deadline]),
  Promise.race([stop, deadline]),
  Promise.race([receipt.promise, deadline]),
]);
emit({
  admissions,
  commands,
  results,
  status,
  outcome,
  readyAtResult,
  manifestAtMs: gated - started,
  elapsedMs,
  maxGapMs,
  polls,
  receipts,
  stop: stopOutcome,
  stopMs,
  receipt: receiptOutcome,
  receiptMs,
});
