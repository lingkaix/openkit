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
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  createNanoHostEffectRequest,
  nanoHostSandboxCreatePayloadDigest,
} from '../runtime/nanohost-effect-identity.js';
import { createNanoHostHarnessRuntime } from '../runtime/nanohost-harness.js';
import { dispatchNanoHostHarnessOperation } from '../runtime/nanohost-harness-records.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  createAndReserveWorkerStorageAttachment,
  getWorkerStorageParticipant,
  getWorkerStoragePlacement,
} from '../runtime/worker-storage-bindings.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { openCoreDb, openCoreReadDb, openWorkspaceDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { createNanoHostCoreReads } from '../storage/nanohost-core-reads.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  enrollAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from './admitted-nanohost.js';
import { ensureLocalUser } from './local-user.js';
import { createTestQueueEntry } from './scheduler-admissions.js';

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
    const sandboxCompatibilityKey = `sha256:${'a'.repeat(64)}`;
    const sandboxBindingRef = 'app-replacement-sandbox-binding';
    const sandboxIntegrationBindingRef = 'app-replacement-idle-sandbox';
    const imageDigest = `sha256:${'f'.repeat(64)}`;
    const workspaceId = allocateEntityId('ws');
    const threadId = allocateEntityId('th');
    const agentSessionId = allocateEntityId('as');
    const userId = ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    const workspace = openWorkspaceDb(root, workspaceId);
    try {
      applyScopedMigrations(workspace);
    } finally {
      workspace.sqlite.close();
    }
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'app-replacement-resident',
      requestedAgentId: 'agent_worker',
      text: 'Prepare the resident Sandbox.',
      threadId,
      triggerActor: { kind: 'user', id: userId },
      turnId: allocateEntityId('tu'),
      workspaceId,
    });
    const { attemptId } = createSchedulerExecutionAttempt(coreDb, {
      entry,
      preparationInput: { admission: entry },
    });
    bindSchedulerExecutionAttemptSession(coreDb, { attemptId, agentSessionId });
    const provider = dispatch.readAcceptedProviderReadiness({
      identityId,
      deploymentId,
      targetId: target.targetId,
      connectionGeneration: target.connectionGeneration,
      physicalEpoch: target.physicalEpoch,
    });
    const timestamp = new Date().toISOString();
    const { owner } = nativeStorage.value;
    let placement: AdmittedWorkerStorageAttachment['placement'];
    const admitted: AdmittedWorkerStorageAttachment = {
      attemptId,
      target,
      read: owner.read,
      write: owner.writeStorageAttachment,
      writeReservation: owner.writeStorageReservation,
      authorizeContributor: (contributor) =>
        contributor.workspaceId === workspaceId &&
        contributor.threadId === threadId &&
        contributor.responsibleUserId === userId,
      isCurrentAttempt: () => {
        const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
        return attempt.phase === 'open' && attempt.agentSessionId === agentSessionId;
      },
      get placement() {
        assert(placement, 'Fixture Create must be prepared before Native reservation.');
        return placement;
      },
    };
    const reserved = await createAndReserveWorkerStorageAttachment(
      coreDb,
      {
        agentSessionId,
        authorizeContributor: admitted.authorizeContributor,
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
        now: timestamp,
        purpose: 'work',
        responsibleUserId: userId,
        runtimeTargetId: target.targetId,
        threadId,
        workspaceId,
        prepareCreate(storage) {
          provider.assertCurrent();
          const request = createNanoHostEffectRequest(
            {
              backendSessionId: 'app-replacement-backend',
              packageSnapshotId: 'app-replacement-package',
            },
            attemptId,
            'sandbox.create',
            {
              credentialBindings: [],
              environment: {},
              imageDigest,
              policyIntent: { additionalFilesystemGrants: [], additionalNetworkEndpoints: [] },
              storage,
            }
          );
          assert(request.input && request.requestId);
          placement = {
            createOperationId: request.requestId,
            createPayloadDigest: nanoHostSandboxCreatePayloadDigest(request.input),
            createDeadline: new Date(Date.parse(timestamp) + 60_000).toISOString(),
            createPrincipalRef: provider.createPrincipalRef,
            providerGatewayRef: provider.providerGatewayRef,
            providerWorkspace: provider.providerWorkspace,
            providerMappingVersion: provider.providerMappingVersion,
            providerRequestUuid: null,
            projection: {
              sandboxBindingRef,
              sandboxIntegrationBindingRef,
              sandboxCompatibilityKey,
              imageDigest,
              environmentClass: 'shared-worker',
              maxOpenSessions: 64,
              maxHarnesses: 8,
              maxActiveTurns: 1,
            },
          };
        },
      },
      admitted
    );
    const observed = owner.read((sqlite) =>
      getWorkerStoragePlacement({ sqlite }, { createAttemptId: attemptId })
    );
    assert(observed.state === 'ready' && observed.value);
    const original = observed.value;
    const targets = reserved.targets
      .filter(({ active }) => active)
      .map((mount) => ({ ...mount, initialized: true }));
    // Supply the fixture provider's matching Create result through the real activation writer.
    const attached = await activateWorkerStorageAttachment(
      coreDb,
      {
        storageRef: reserved.storageRef,
        expectedRevision: reserved.revision,
        attachmentGeneration: reserved.attachmentGeneration,
        sandboxBindingRef,
        targets,
        createSuccess: {
          original,
          connectionGeneration: target.connectionGeneration,
          result: {
            sandboxId: original.providerAddress,
            state: original.providerAddress,
            providerNativeId: 'app-replacement-native-id',
            storage: {
              storageRef: reserved.storageRef,
              attachmentGeneration: reserved.attachmentGeneration,
              layoutDigest: reserved.layoutDigest,
              scopeDigest: reserved.scopeDigest,
              targets: targets.map(({ target: mount, volumeRef, initialized }) => ({
                target: mount,
                volumeRef,
                initialized,
              })),
            },
          },
        },
      },
      admitted
    );
    assert.equal(attached.state, 'attached');
    const participant = owner.read((sqlite) =>
      getWorkerStorageParticipant({ sqlite }, { admissionAttemptId: attemptId })
    );
    assert(participant.state === 'ready' && participant.value);
    assert.equal(participant.value.storageRef, attached.storageRef);
    assert.equal(participant.value.attachmentGeneration, attached.attachmentGeneration);
    assert.equal(participant.value.releaseProofRef, null);
    await createNanoHostHarnessRuntime(owner, {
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
      sandboxRuntimeId: original.sandboxRuntimeId,
      runtimeTargetId: target.targetId,
      timestamp,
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
