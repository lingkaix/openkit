/** Native Core listener for the idle Harness App replacement regression. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Http2ServerRequest } from 'node:http2';
import { createInterface } from 'node:readline';
import { serve } from '@hono/node-server';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import type { AuthVariables } from '../auth/middleware.js';
import { registerNanoHostTransportAdmissionRoutes } from '../auth/nanohost-transport-admission.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import { createOpenKitAccessTokenSecret } from '../auth/nanohost-transport-token.js';
import { enrollNanoHostTransportIdentity } from '../auth/nanohost-transport-token-store.js';
import { createNanoHostHarnessRuntime } from '../runtime/nanohost-harness.js';
import { dispatchNanoHostHarnessOperation } from '../runtime/nanohost-harness-records.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import {
  createWorkerStorageBinding,
  workerStorageProviderAddress,
} from '../runtime/worker-storage-binding-records.js';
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
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from './admitted-nanohost.js';

const [root, peerMode] = process.argv.slice(2);
const pairing = peerMode === 'runtime-pair';
const successorPort = pairing ? undefined : peerMode;
assert(root);
const coreDb = successorPort === undefined ? openCoreDb(root) : openCoreReadDb(root);
let identityId = 'host_00000000-0000-7001-8000-000000000001';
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
  const observed = readTarget(identityId);
  assert.equal(observed.state, 'ready');
  return observed.value;
};
let secret: string | undefined;
let tokenId: string | undefined;
let readPublicTarget: (() => Promise<unknown>) | undefined;
if (pairing) {
  const token = await enrollAdmittedTestNanoHost(coreDb, nativeStorage);
  identityId = token.identityId;
  tokenId = token.record.tokenId;
  secret = token.secret;
  readPublicTarget = token.readRuntimeTarget;
} else if (successorPort === undefined) {
  const token = await enrollNanoHostTransportIdentity(nativeStorage.value, {
    deploymentId,
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    now,
    ownerNanoHostIdentityId: identityId,
    responsibleServerAdminActorId: 'fixture-admin',
    secret: createOpenKitAccessTokenSecret(),
    tokenId: allocateEntityId('nhtok'),
  });
  secret = token.secret;
} else {
  const restart = await transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
    kind: 'restart',
    observedAt: now.toISOString(),
  });
  assert.equal(restart.state, 'ready');
}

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
    const sandboxRuntimeId = 'sbxi_00000000-0000-7001-8000-000000000001';
    const sandboxCompatibilityKey = `sha256:${'a'.repeat(64)}`;
    const sandboxBindingRef = 'app-replacement-sandbox-binding';
    const sandboxIntegrationBindingRef = 'app-replacement-idle-sandbox';
    const imageDigest = `sha256:${'f'.repeat(64)}`;
    mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
      const storage = createWorkerStorageBinding(
        { sqlite },
        {
          deploymentId,
          layout: {
            family: 'openkit-worker',
            version: '1',
            uid: 1000,
            gid: 1000,
            workingDirectory: '/workspace',
            platform: { architecture: 'amd64', os: 'linux' },
            targets: [{ target: '/workspace' }],
          },
          runtimeTargetId: target.targetId,
          storageRef: 'wst_00000000-0000-7001-8000-000000000001',
          workspaceId: 'ws_00000000-0000-7001-8000-000000000001',
        }
      );
      sqlite
        .prepare(
          `UPDATE worker_storage_bindings
           SET attachment_generation = 1, state = 'attached', current_sandbox_binding_ref = ?
           WHERE storage_ref = ?`
        )
        .run(sandboxBindingRef, storage.storageRef);
      sqlite
        .prepare(
          `INSERT INTO sandbox_runtime_records (
             sandbox_runtime_id, runtime_target_id, origin_host_epoch_id, storage_ref,
             writer_generation, schema_version, provider_gateway_ref, provider_workspace,
             provider_address, provider_mapping_version, create_attempt_id, create_operation_id,
             create_payload_digest, create_principal_ref, create_deadline, provider_request_uuid,
             provider_native_id, release_proof_ref, sandbox_binding_ref,
             sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest,
             environment_class, max_open_sessions, max_harnesses, max_active_turns,
             lifecycle_state, health_state, drain_state, cleanup_state, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 1, 1, ?, 'original-workspace', ?, 1,
             'attempt_00000000-0000-7001-8000-000000000001', 'app-replacement-original-create',
             ?, 'sha256:${'e'.repeat(64)}', '2099-01-01T00:00:00Z', NULL,
             'app-replacement-native-id', NULL, ?, ?, ?, ?, 'shared-worker', 64, 8, 1,
             'open', 'ready', 'accepting', 'clean', ?, ?)`
        )
        .run(
          sandboxRuntimeId,
          target.targetId,
          target.physicalEpoch,
          storage.storageRef,
          `sha256:${'d'.repeat(64)}`,
          workerStorageProviderAddress(sandboxRuntimeId),
          `sha256:${'a'.repeat(64)}`,
          sandboxBindingRef,
          sandboxIntegrationBindingRef,
          sandboxCompatibilityKey,
          imageDigest,
          storage.createdAt,
          storage.createdAt
        );
    });
    await createNanoHostHarnessRuntime(nativeStorage.value.owner, {
      adapterId: 'codex',
      adapterVersion: '0.166.0',
      harnessBindingRef: 'app-replacement-harness-binding',
      harnessCompatibilityKey: 'b'.repeat(64),
      harnessInstanceId: 'app-replacement-harness',
      imageDigest,
      originPhysicalEpoch: target.physicalEpoch,
      sandboxBindingRef,
      sandboxCompatibilityKey,
      sandboxIntegrationBindingRef,
      sandboxRuntimeId,
      runtimeTargetId: target.targetId,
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
  sessionAuthority: authority,
});
const dispatch = createNanoHostSessionDispatch({ coreDb, sessionAuthority: authority });
registerNanoHostSessionEffectRoutes({ app, dispatch });
registerNanoHostSessionSemanticRoutes({
  app,
  coreDb,
  dispatch,
  nanoHostConfig: { identityId, deploymentId },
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
    const readRuntimeTarget = readPublicTarget;
    assert(readRuntimeTarget);
    const { cli, expected } = JSON.parse(line.slice(5));
    // The original operator owns all nonce, digest and three-observation joins.
    const { observeOperatorHost, admitHostObservation } = await import(
      new URL('../../../../scripts/host-worker-update/host-observation.mjs', import.meta.url).href
    );
    const host = await observeOperatorHost('https://runtime-pair.invalid', expected, {
      call: async (operation: string, input: unknown) => {
        assert.equal(operation, 'nanohost.runtime-target');
        assert.deepEqual(input, {});
        return readRuntimeTarget();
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
emit({
  port: address.port,
  deploymentId,
  secret,
  ...(pairing ? { identityId, tokenId } : {}),
});
