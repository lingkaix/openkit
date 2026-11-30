/** Native Core listener for the idle Harness App replacement regression. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Http2ServerRequest } from 'node:http2';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import type { AuthVariables } from '../auth/middleware.js';
import { registerNanoHostTransportAdmissionRoutes } from '../auth/nanohost-transport-admission.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import { createNanoHostHarnessRuntime } from '../runtime/nanohost-harness.js';
import { dispatchNanoHostHarnessOperation } from '../runtime/nanohost-harness-records.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { openCoreDb, openCoreReadDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { createNanoHostCoreReads } from '../storage/nanohost-core-reads.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import {
  enrollAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from './admitted-nanohost.js';

const [root, peerMode] = process.argv.slice(2);
const pairing = peerMode === 'runtime-pair';
const successorPort = pairing ? undefined : peerMode;
assert(root);
const coreDb = successorPort === undefined ? openCoreDb(root) : openCoreReadDb(root);
let identityId: string;
const targetId = 'native-session-fixture';
const { deploymentId } = readDataRootLayoutMarker(root);
const now = new Date();
const releaseIdentity = { sourceCommit: 'a'.repeat(40), releaseTag: 'v0.1.0' };
if (successorPort === undefined) {
  applyMigrations(coreDb);
} else {
  const scope = nativeProductScope(root, { kind: 'server' });
  await getControlStoreWorkerClient().open({
    database: `core:${scope.path}`,
    path: scope.path,
    dataRoot: root,
    create: false,
    initialize: 'core',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
}
const nativeStorage =
  successorPort === undefined
    ? await openAdmittedTestNanoHost(coreDb)
    : await reopenAdmittedTestNanoHost(coreDb);
const { readTarget } = createNanoHostCoreReads(nativeStorage.value.owner);
const observeTarget = () => {
  const observed = readTarget(targetId);
  assert.equal(observed.state, 'ready');
  if (observed.value) {
    assert.equal(observed.value.targetId, targetId);
    assert.equal(observed.value.identityId, identityId);
  }
  return observed.value;
};
let secret: string | undefined;
let tokenId: string | undefined;
let readPublicTarget: (() => Promise<unknown>) | undefined;
if (successorPort === undefined) {
  const token = await enrollAdmittedTestNanoHost(coreDb, nativeStorage);
  identityId = token.identityId;
  tokenId = token.record.tokenId;
  secret = token.secret;
  readPublicTarget = token.readRuntimeTarget;
} else {
  const registration = nativeStorage.value.owner.read(
    (sqlite) =>
      sqlite
        .prepare('SELECT identity_id FROM nanohost_integration_identities WHERE deployment_id = ?')
        .get(deploymentId) as { identity_id: string } | undefined
  );
  assert.equal(registration.state, 'ready');
  assert(registration.state === 'ready' && registration.value);
  identityId = registration.value.identity_id;
  const restart = await transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
    kind: 'restart',
    observedAt: now.toISOString(),
  });
  assert.equal(restart.state, 'ready');
}

const nanoHostConfig = {
  identityId: targetId,
  deploymentId,
  bind: { host: '127.0.0.1', port: 4318 },
  credentialRef: 'nanohost-transport:fixture',
  rendezvousUrl: 'http://127.0.0.1',
  credentialSlots: {
    A: {
      secretPath: join(root, 'enrollment-A.token'),
      companionPath: join(root, 'enrollment-A.meta'),
    },
    B: {
      secretPath: join(root, 'enrollment-B.token'),
      companionPath: join(root, 'enrollment-B.meta'),
    },
  },
};
assert.notEqual(targetId, identityId);
const emit = (observation: object) => process.stdout.write(`${JSON.stringify(observation)}\n`);
const authority = createNanoHostTransportSessionAuthority();
const pollCanDispatch = Promise.withResolvers<void>();
const closeCanPublish = Promise.withResolvers<void>();
const originalAdmit = authority.admit;
if (successorPort === undefined && !pairing) {
  // Hold the real close publisher until the resident poll observes the shutdown boundary.
  authority.admit = (input) =>
    originalAdmit({
      ...input,
      onClose: async (closed) => {
        assert.equal(authority.mayCarryWork(input.physicalConnection), false);
        pollCanDispatch.resolve();
        await closeCanPublish.promise;
        await input.onClose?.(closed);
      },
    });
}

const app = new Hono<{ Variables: AuthVariables }>();
if (successorPort === undefined && !pairing) {
  app.use('/api/nanohost/transport/session/readiness', async (context, next) => {
    await next();
    assert.equal(context.res.status, 204);
    const target = observeTarget();
    assert(target?.physicalEpoch);
    await createNanoHostHarnessRuntime(nativeStorage.value.owner, {
      adapterId: 'codex',
      adapterVersion: '0.166.0',
      harnessBindingRef: 'app-replacement-harness-binding',
      harnessCompatibilityKey: 'b'.repeat(64),
      harnessInstanceId: 'app-replacement-harness',
      imageDigest: `sha256:${'f'.repeat(64)}`,
      originPhysicalEpoch: target.physicalEpoch,
      sandboxBindingRef: 'app-replacement-sandbox-binding',
      sandboxCompatibilityKey: 'a'.repeat(64),
      sandboxIntegrationBindingRef: 'app-replacement-idle-sandbox',
      sandboxRuntimeId: 'app-replacement-sandbox',
      runtimeTargetId: targetId,
      timestamp: new Date().toISOString(),
    });
  });
}
let pairGeneration = 0;
if (pairing) {
  app.use('/api/nanohost/transport/effects/*', async (_context, next) => {
    // Arrival proves the coordinator received readiness ACK; an empty poll can remain held.
    const target = observeTarget();
    if (target?.ready && target.connectionGeneration !== pairGeneration) {
      pairGeneration = target.connectionGeneration;
      emit({ runtimePairReady: true, generation: pairGeneration, epoch: target.physicalEpoch });
    }
    await next();
  });
}
let polls = 0;
app.use('/worker-control/harness/poll', async (context, next) => {
  const poll = ++polls;
  if (successorPort === undefined && poll === 2) {
    const incoming = (context.env as { incoming: Http2ServerRequest }).incoming;
    emit({ poll: 'in-flight' });
    await pollCanDispatch.promise;
    await next();
    emit({ poll: 'during-shutdown', streamDestroyed: incoming.stream.destroyed });
    return;
  }
  await next();
  // A second successor poll proves the same shim received the first reply.
  if (poll === (successorPort === undefined ? 1 : 2)) {
    assert.equal(context.res.status, 204, 'the resident Harness has no queued work');
    const target = observeTarget();
    assert(target?.ready);
    emit({
      generation: target.connectionGeneration,
      epoch: target.physicalEpoch,
      predecessorFenced: target.predecessorFenced,
    });
  }
});
registerNanoHostTransportAdmissionRoutes({
  app,
  coreDb,
  nativeStorage,
  nanoHostConfig,
  sessionAuthority: authority,
});
const dispatch = createNanoHostSessionDispatch({ coreDb, sessionAuthority: authority });
registerNanoHostSessionEffectRoutes({ app, dispatch });
registerNanoHostSessionSemanticRoutes({
  app,
  coreDb,
  dispatch,
  nanoHostConfig,
  nativeStorage,
  nativeHarnessLifecycle: {
    async dispatch(query) {
      // This fixture carries only idle polls. Use the original binding and queue
      // lookup on the admitted reader, which refuses any actual dispatch write.
      const observed = nativeStorage.value.owner.read((sqlite) =>
        dispatchNanoHostHarnessOperation(coreDb, query, { owner: { sqlite } })
      );
      assert.equal(observed.state, 'ready');
      assert.equal(observed.value, null, 'the resident Harness has no queued work');
      return observed.value;
    },
    async settle() {
      throw new Error('The idle Harness fixture does not settle operations.');
    },
  },
  releaseIdentity,
});
const server = serve({
  createServer,
  fetch: app.fetch,
  hostname: '127.0.0.1',
  port: Number(successorPort ?? 0),
});
await once(server, 'listening');
const address = server.address();
assert(address && typeof address !== 'string');

const commands = createInterface({ input: process.stdin });
commands.on('line', async (line) => {
  if (pairing && line === 'reconnect') {
    await authority.closeAllPhysicalConnections();
    return;
  }
  if (pairing && line.startsWith('pair ')) {
    assert(readPublicTarget);
    const { cli, expected } = JSON.parse(line.slice(5));
    // The original operator owns all nonce, digest and three-observation joins.
    const { observeOperatorHost, admitHostObservation } = await import(
      new URL('../../../../scripts/host-worker-update/host-observation.mjs', import.meta.url).href
    );
    const host = await observeOperatorHost('https://runtime-pair.invalid', expected, {
      call: async (operation: string, input: unknown) => {
        assert.equal(operation, 'nanohost.runtime-target');
        assert.deepEqual(input, {});
        return readPublicTarget!();
      },
      runOperator: async (_target: string, request: { stdin: string; timeoutMs: number }) => {
        const result = spawnSync(cli, ['inspect'], {
          input: request.stdin,
          encoding: 'utf8',
          timeout: request.timeoutMs,
          maxBuffer: 16384,
        });
        return {
          exitCode: result.status,
          signal: result.signal,
          timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT',
          stdout: result.stdout,
          stderr: result.stderr,
        };
      },
    });
    const changed = structuredClone(host);
    const epoch = changed.inspection.physicalEpoch;
    changed.inspection.physicalEpoch = epoch.slice(0, -1) + (epoch.endsWith('0') ? '1' : '0');
    assert.throws(() => admitHostObservation(changed, expected), /Host observation unavailable/);
    admitHostObservation(host, expected);
    emit({ runtimePair: true, inspectionEpochOnlyRefused: true, restored: true });
    return;
  }
  assert.equal(line, 'publish-close');
  closeCanPublish.resolve();
});
process.once('SIGTERM', async () => {
  const listenerClosed = new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
  await authority.closeAllPhysicalConnections();
  await listenerClosed;
  const target = observeTarget();
  assert(target);
  emit({ stopped: true, ready: target.ready, generation: target.connectionGeneration });
  coreDb.sqlite.close();
  await shutdownControlStoreWorkerClient();
  commands.close();
  process.stdin.destroy();
});
// The attempt-local credential is available only to the Rust caller's private pipe.
emit({ port: address.port, deploymentId, identityId, tokenId, secret });
