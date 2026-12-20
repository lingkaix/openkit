/** Native H2 peer for NanoHost's H1 slow-pull qualification. Uses the shipping lease clock. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http2';
import { setTimeout as delay } from 'node:timers/promises';
import { getRequestListener } from '@hono/node-server';
import { allocateEntityId } from '@openkit/protocol';
import { HostSandboxObjectSpecSchema } from '@openkit/worker-protocol';
import { Hono } from 'hono';
import { settlePreparedNanoHostImage } from '../app.js';
import type { AuthVariables } from '../auth/middleware.js';
import { registerNanoHostTransportAdmissionRoutes } from '../auth/nanohost-transport-admission.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import { createOpenKitAccessTokenSecret } from '../auth/nanohost-transport-token.js';
import { enrollNanoHostTransportIdentity } from '../auth/nanohost-transport-token-store.js';
import { FsStore } from '../lib/store.js';
import { createListenerFetches } from '../nanohost-listener.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempt-records.js';
import {
  createProductionNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import { createWorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { openCoreDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { openAdmittedTestNanoHost } from './admitted-nanohost.js';
import { ensureLocalUser } from './local-user.js';
import { TEST_WORKER_RELEASE_IDENTITY as releaseIdentity } from './release-identity.js';

import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

// Do not leave the listener running if the test process exits abruptly.
process.stdin.on('end', () => process.exit(0));
const manifest = once(process.stdin, 'data');
const [root, setup] = process.argv.slice(2);
assert(setup);
const { digest, spec: rawSpec } = JSON.parse(setup);
const spec = HostSandboxObjectSpecSchema.parse(rawSpec);
assert(root && digest && /^sha256:[0-9a-f]{64}$/.test(digest));
const coreDb = openCoreDb(root);
applyMigrations(coreDb);
const actor = { kind: 'user' as const, id: ensureLocalUser(coreDb) };
// Bind the same scheduler attempt, package and Sandbox as the standing Host spec.
const store = new FsStore({ dataRoot: root });
const { id: workspaceId } = await store.createWorkspace('Cold pull');
recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: actor.id });
const { id: threadId } = await store.createThread(workspaceId, 'Concurrent Stop');
const entry = createSchedulerAdmissionEntry(coreDb, {
  workspaceId,
  threadId,
  turnId: allocateEntityId('tu'),
  queueEntryId: `queue-${spec.attemptId}`,
  backendId: 'nanohost',
  triggerActor: actor,
  inputRef: {
    owner: { kind: 'workspace', workspaceId },
    inputId: 'in_sibling',
    digest: '1'.repeat(64),
  },
  requestedAgentId: 'agent_worker',
});
const { attemptId } = createSchedulerExecutionAttempt(coreDb, {
  entry,
  attemptId: spec.attemptId,
  preparationInput: {},
});
bindSchedulerExecutionAttemptSession(coreDb, { attemptId, launchId: allocateEntityId('launch') });
finalizeSchedulerExecutionAttemptInput(coreDb, {
  attemptId,
  inputRef: spec.packageSnapshotId,
  bindingRef: spec.sandboxBindingRef,
});
const nativeStorage = await openAdmittedTestNanoHost(coreDb);
const readTarget = (targetId: string) => nativeStorage.value.owner.readRuntimeTarget(targetId);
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
let stopMs: number | null = null;
const commands = new Set<string>();
let results = 0;
const dispatch = createProductionNanoHostSessionDispatch({
  coreDb,
  nativeStorage,
  sessionAuthority,
  async settlePreparedImage(request) {
    const { settlement } = request;
    assert.equal(settlement.operation, 'image.acquire');
    assert(commands.has(settlement.requestId));
    assert.equal(settlement.outcome.kind, 'success');
    assert.equal(settlement.outcome.imageDigest, digest);
    await settlePreparedNanoHostImage(coreDb, nativeStorage, request);
    results++;
  },
});
registerNanoHostTransportAdmissionRoutes({ app, nativeStorage, sessionAuthority });
registerNanoHostSessionSemanticRoutes({
  app,
  coreDb,
  dispatch,
  nativeStorage,
  nativeHarnessLifecycle: nativeStorage.value.owner.harnessTurnLifecycle,
  releaseIdentity,
  nanoHostConfig: { identityId, deploymentId },
});
registerNanoHostSessionEffectRoutes({
  app,
  dispatch: {
    ...dispatch,
    objectExchange: {
      ...dispatch.objectExchange,
      async exchange(...args) {
        const desired = await dispatch.objectExchange.exchange(...args);
        for (const object of desired.objects) {
          if (object.kind !== 'image' || object.want !== 'run') continue;
          if (object.spec.operation === 'inspect') {
            assert.equal(object.spec.imageDigest, digest);
            continue;
          }
          assert.equal(object.spec.operation, 'acquire');
          assert.equal(object.spec.imageReference, `ghcr.io/openkit/worker@${digest}`);
          commands.add(object.id);
          if (!started) started = lastPoll = performance.now();
        }
        return desired;
      },
    },
  },
});
const listener = getRequestListener(createListenerFetches(app.fetch).nanoHostFetch);
const effects = createWorkerEnvironmentRuntimeEffects(dispatch, releaseIdentity);
const emit = (data: object) => process.stdout.write(`${JSON.stringify(data)}\n`);
const ready = Promise.withResolvers<number>();
let admissions = 0;
let started = 0;
let lastPoll = 0;
let maxGapMs = 0;
let polls = 0;
let elapsedMs = 0;
let readyAtResult: boolean | undefined;
const server = createServer((request, response) => {
  const path = request.url.slice('/api/nanohost/transport/'.length);
  const arrived = performance.now();
  response.once('finish', () => {
    const status = response.statusCode;
    if (path === 'session/readiness' && status === 204) {
      admissions++;
      ready.resolve(status);
    }
    if (path === 'objects/exchange' && status === 200 && started && arrived > started) {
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
const status = await ready.promise;
const target = await readTarget(identityId);
assert(target.state === 'ready' && target.value?.ready);
assert.equal(target.value.physicalEpoch, spec.originPhysicalEpoch);
const exchange = dispatch.objectExchange;
const created = await exchange.startSandboxObject({ spec });
assert.equal(created.state, 'created');
// Create may return before the Host reports a running Sandbox.
for (;;) {
  const run = await exchange.readSandboxObjectStatus(spec.incarnationId);
  assert(run && run.want === 'run' && run.spec.createRequestId === spec.createRequestId);
  assert.equal(run.spec.deleteRequestId, spec.deleteRequestId);
  if (run.lastStatus?.phase === 'running') {
    assert.equal(run.lastStatus.id, spec.incarnationId);
    assert.equal(run.lastObservedEpoch, spec.originPhysicalEpoch);
    break;
  }
  assert(
    run.lastStatus === null || run.lastStatus.phase === 'attempting',
    `Unexpected sibling status: ${run.lastStatus?.phase}`
  );
  await delay(10);
}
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
  .then(async (image) => {
    const target = await readTarget(identityId);
    assert.equal(target.state, 'ready');
    readyAtResult = target.value?.ready;
    elapsedMs = performance.now() - started;
    return image.imageDigest === digest ? 'prepared' : 'wrong-digest';
  });
// Only the registry fixture can signal entry. Neither a queued command nor
// an H2 response alone proves that the Host has started the pull.
const stop = manifest
  .then(async () => {
    gated = performance.now();
    const { incarnationId, sandboxId, deleteRequestId, originPhysicalEpoch } = spec;
    const proof = await exchange.stopSandboxObject({
      incarnationId,
      sandboxId,
      deleteRequestId,
      originPhysicalEpoch,
    });
    stopMs = performance.now() - gated;
    assert.equal(proof.proofKind, 'exact');
    assert.equal(proof.incarnationId, incarnationId);
    assert.equal(proof.sandboxId, sandboxId);
    assert.equal(proof.originPhysicalEpoch, originPhysicalEpoch);
    assert.equal(proof.observingPhysicalEpoch, originPhysicalEpoch);
    return proof.state;
  })
  .catch(() => 'rejected');
const outcome = await preparation;
const stopOutcome = await Promise.race([stop, delay(2000, 'pending')]);
emit({
  admissions,
  commands: commands.size,
  results,
  status,
  outcome,
  readyAtResult,
  manifestAtMs: gated - started,
  elapsedMs,
  maxGapMs,
  polls,
  stop: stopOutcome,
  stopMs,
});
