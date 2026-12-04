/**
 * Real NanoCore producer peer for the S6 W1 cross-language witness.
 *
 * Drives the unmodified Core Turn producer (`createConfiguredWorkerLifecycleRuntime`) over
 * authenticated HTTP/2 TLS transport routes to a real Rust NanoHost receiver without injecting
 * or synthesizing missing S6 incarnation identities.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createSecureServer } from 'node:http2';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { allocateEntityId } from '@openkit/protocol';
import { canonicalNativeEnvironment } from '@openkit/worker-protocol';
import { Hono } from 'hono';
import { createApp, prepareNanoHostOwner } from '../app.js';
import type { AuthVariables } from '../auth/middleware.js';
import { registerNanoHostTransportAdmissionRoutes } from '../auth/nanohost-transport-admission.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import { createOpenKitAccessTokenSecret } from '../auth/nanohost-transport-token.js';
import { enrollNanoHostTransportIdentity } from '../auth/nanohost-transport-token-store.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import { listWorkerBackendSessions } from '../runtime/worker-backend-session-records.js';
import {
  admitWorkerImageEnvironment,
  insertWorkerImageSettlementInTransaction,
} from '../runtime/worker-image-settlements-records.js';
import { listWorkerStorageBindings } from '../runtime/worker-storage-binding-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { openCoreDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from './admitted-nanohost.js';
import { createTestAgentSetup, createTestGatewayConfig } from './agent-environment.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from './local-user.js';
import { operationRequest } from './operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from './release-identity.js';

const root = process.argv[2];
assert(root, 'Rust W1 witness must supply an isolated temporary directory.');

const certFile = join(root, 'certificate.pem');
execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=OpenKit S6 W1 CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-keyout',
    join(root, 'ca-key.pem'),
    '-out',
    join(root, 'ca.pem'),
  ],
  { stdio: 'pipe' }
);
execFileSync(
  'openssl',
  [
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=localhost',
    '-keyout',
    join(root, 'key.pem'),
    '-out',
    join(root, 'server.csr'),
  ],
  { stdio: 'pipe' }
);
writeFileSync(
  join(root, 'extensions.cnf'),
  'basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n'
);
execFileSync(
  'openssl',
  [
    'x509',
    '-req',
    '-in',
    join(root, 'server.csr'),
    '-CA',
    join(root, 'ca.pem'),
    '-CAkey',
    join(root, 'ca-key.pem'),
    '-set_serial',
    '2',
    '-days',
    '1',
    '-extfile',
    join(root, 'extensions.cnf'),
    '-out',
    certFile,
  ],
  { stdio: 'pipe' }
);

const coreDb = openCoreDb(root);
applyMigrations(coreDb);
ensureLocalUser(coreDb);
const store = new FsStore({ dataRoot: root });
const workspace = await store.createWorkspace('S6 W1 Workspace');
const thread = await store.createThread(workspace.id, 'S6 W1 Thread', undefined, 'conversation', {
  visibility: 'workspace',
});
recordWorkspaceOwnerMembership({
  coreDb,
  ownerUserId: FIXTURE_LOCAL_USER_ID,
  workspaceId: workspace.id,
});

const identityId = 'nanohost-a';
const { deploymentId } = readDataRootLayoutMarker(root);
const nanoHostConfig = { identityId, deploymentId, targetId: identityId };
const nativeStorage = await openAdmittedTestNanoHost(coreDb);
const imageDigest = process.argv[3] ?? `sha256:${'a'.repeat(64)}`;
const setup = createTestAgentSetup({ imageRef: imageDigest, requiredCapabilities: [] });

// Pre-admit the image digest in the NanoHost metadata store so Core proceeds directly to sandbox.create.
const image = materializeRuntimeImage(setup.manifest.runtime.image);
const inputDigest = commandInputHash(image);
const defaultsDigest = `sha256:${createHash('sha256').update(canonicalNativeEnvironment({})).digest('hex')}`;
const imageRequestId = createHash('sha256').update(`native-test:${inputDigest}`).digest('hex');
const imageCandidate = {
  authoredArtifactId: allocateEntityId('ar'),
  authoredArtifactVersion: 1 as const,
  authoredContentDigest: inputDigest,
  inputDigest,
};
mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
  insertWorkerImageSettlementInTransaction(
    { sqlite },
    {
      ...imageCandidate,
      requestId: imageRequestId,
      operation: image.kind === 'build' ? 'image.build' : 'image.acquire',
      outcome: { kind: 'success', imageDigest },
    }
  );
  admitWorkerImageEnvironment({ sqlite }, imageCandidate, {
    imageDigest,
    defaultsDigest,
    values: {},
  });
});

const now = new Date();
const token = await enrollNanoHostTransportIdentity(nativeStorage.value, {
  deploymentId,
  expiresAt: new Date(now.getTime() + 120_000).toISOString(),
  now,
  ownerNanoHostIdentityId: identityId,
  responsibleServerAdminActorId: 'fixture-admin',
  secret: createOpenKitAccessTokenSecret(),
  tokenId: allocateEntityId('nhtok'),
});

const authority = createNanoHostTransportSessionAuthority();
const rawDispatch = createNanoHostSessionDispatch({
  coreDb,
  nativeStorage,
  sessionAuthority: authority,
});
let capturedCreatePayload: Record<string, unknown> | null = null;
let reported = false;
// Match the Rust Host's `stored_layout()` fixture for `image.inspect` (no Docker daemon in unit test);
// every lifecycle effect (`image.acquire`, `storage.inspect`, `sandbox.create`, `sandbox.delete`)
// flows unmodified over authenticated TLS HTTP/2 to the real Rust NanoHost decoder.
const dispatch: typeof rawDispatch = {
  ...rawDispatch,
  effect(requestOrConnection: object, carried?: Parameters<typeof rawDispatch.effect>[1]) {
    const req = (carried ?? requestOrConnection) as {
      kind?: string;
      input?: Record<string, unknown>;
      requestId?: string;
    };
    if (req.kind === 'image.inspect') {
      const uid = process.getuid?.() ?? 1000;
      const gid = process.getgid?.() ?? 1000;
      return Promise.resolve({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        digest: req.input?.imageDigest ?? imageDigest,
        environmentDefaults: {
          defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
          values: {},
        },
        platform: { architecture: 'arm64', os: 'linux' },
        storageLayout: {
          family: 'openkit-worker',
          version: '1',
          uid,
          gid,
          workingDirectory: '/tmp/openkit-bootstrap',
          targets: ['/openkit/threads', '/sandbox', '/workspace'].map((target) => ({ target })),
        },
      });
    }
    if (req.kind === 'sandbox.create' && !capturedCreatePayload && req.input) {
      capturedCreatePayload = { ...req.input, requestId: req.requestId };
      process.stdout.write(
        `${JSON.stringify({
          event: 'create-enqueued',
          sandboxId: req.input.sandboxId,
          storage: req.input.storage,
        })}\n`
      );
      return new Promise<string>((resolve) => {
        let buf = '';
        const onData = (chunk: Buffer | string) => {
          buf += chunk.toString();
          if (buf.includes('\n')) {
            process.stdin.off('data', onData);
            resolve(buf);
          }
        };
        process.stdin.on('data', onData);
      }).then(() => rawDispatch.effect(requestOrConnection as never, carried as never));
    }
    return rawDispatch.effect(requestOrConnection as never, carried as never);
  },
};
const fileAdmission = new FileStorageAdmission(root, () => 0n);
const runtime = createConfiguredWorkerLifecycleRuntime({
  releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
  env: {},
  coreDb,
  store,
  fileAdmission,
  readRuntimeConfig: () =>
    createInMemoryRuntimeConfigSnapshot({
      dataRoot: root,
      workspaceConfigs: loadRuntimeConfig(root).workspaceConfigs,
    }),
  nanoHostSessionDispatch: dispatch,
  nanoHostRecovery: testNanoHostRecoveryJoins(nativeStorage),
});
const nanoHostStorage = await prepareNanoHostOwner(coreDb, { enabled: () => true });
assert.equal(nanoHostStorage.state, 'ready');
const coreApp = createApp({
  coreDb,
  dataRoot: root,
  store,
  turnExecutor: runtime.turnExecutor,
  fileAdmission,
  localUserId: FIXTURE_LOCAL_USER_ID,
  nanoHostStorage,
  agentManifests: [setup.manifest],
  gatewayConfig: createTestGatewayConfig(),
  providerRegistry: new ProviderRegistry([
    {
      defaultModel: 'openai/gpt-5.2',
      displayName: 'S6 W1 inference provider',
      id: 'agent-openrouter',
      kind: 'local',
      models: ['openai/gpt-5.2'],
    },
  ]),
  openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
});

let startedTurn = false;
const transportApp = new Hono<{ Variables: AuthVariables }>();
transportApp.use('/api/nanohost/transport/session/readiness', async (context, next) => {
  await next();
  if (context.res.status === 204 && !startedTurn) {
    startedTurn = true;
    void Promise.resolve(
      coreApp.request(
        ...operationRequest(
          'task.start',
          { workspaceId: workspace.id, threadId: thread.id },
          {
            body: JSON.stringify({
              requestId: '019af584-0000-7abc-8123-456789abc001',
              input: 'S6 W1 real Core producer round-trip',
            }),
          }
        )
      )
    )
      .then(async (res) => {
        if (res.status !== 202) {
          console.error('s6-w1 task.start non-202:', res.status, await res.text());
        }
      })
      .catch((err) => console.error('s6-w1 task.start error:', err));
  }
});
async function emitObservation(wireCreateResult: unknown) {
  if (reported || !capturedCreatePayload) return;
  reported = true;
  try {
    const beforeReopen = readAdmittedTestNanoHost(coreDb, (sqlite) => ({
      backendSessions: listWorkerBackendSessions({ sqlite }),
      storageBindings: listWorkerStorageBindings(
        { sqlite },
        { workspaceId: workspace.id, authorizeContributor: () => true }
      ),
      runtimeTarget: getNanoHostRuntimeTarget({ sqlite }, identityId),
    }));
    // Fresh read through the admitted NanoHost owner verifies durable persisted state.
    const afterReopen = readAdmittedTestNanoHost(coreDb, (sqlite) => ({
      backendSessions: listWorkerBackendSessions({ sqlite }),
      storageBindings: listWorkerStorageBindings(
        { sqlite },
        { workspaceId: workspace.id, authorizeContributor: () => true }
      ),
      runtimeTarget: getNanoHostRuntimeTarget({ sqlite }, identityId),
    }));
    process.stdout.write(
      `${JSON.stringify({
        event: 'create-observed',
        wireCreatePayload: capturedCreatePayload,
        wireCreateResult,
        beforeReopen,
        afterReopen,
      })}\n`
    );
  } catch (error) {
    console.error('s6-w1 emitObservation error:', error);
    process.exit(1);
  }
}
transportApp.use('/api/nanohost/transport/effects/sandbox.create/result', async (context, next) => {
  await next();
  await emitObservation({ status: context.res.status });
});

registerNanoHostTransportAdmissionRoutes({
  app: transportApp,
  coreDb,
  nativeStorage,
  sessionAuthority: authority,
});
registerNanoHostSessionSemanticRoutes({
  releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
  app: transportApp,
  coreDb,
  dispatch,
  nanoHostConfig,
  nativeStorage,
});
registerNanoHostSessionEffectRoutes({
  app: transportApp,
  dispatch,
});

const server = serve({
  createServer: createSecureServer,
  fetch: transportApp.fetch,
  hostname: '127.0.0.1',
  port: 0,
  serverOptions: { cert: readFileSync(certFile), key: readFileSync(join(root, 'key.pem')) },
});
await once(server, 'listening');
const address = server.address();
assert(address && typeof address !== 'string');
process.stdout.write(
  `${JSON.stringify({ port: address.port, deploymentId, secret: token.secret, identityId })}\n`
);
