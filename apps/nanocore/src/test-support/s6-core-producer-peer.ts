/**
 * Real NanoCore producer peer for the S6 W1 cross-language witness.
 *
 * Drives the App Task operation and its configured Worker runtime over
 * authenticated HTTP/2 TLS transport routes to a real Rust NanoHost receiver without injecting
 * or synthesizing missing S6 incarnation identities.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createSecureServer } from 'node:http2';
import { dirname, join } from 'node:path';
import { serve } from '@hono/node-server';
import {
  OPERATION_DEFINITIONS,
  type OperationId,
  type OperationInput,
  type OperationOutput,
} from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import {
  createApp,
  getNanoHostTransportSessionAuthority,
  settlePreparedNanoHostImage,
} from '../app.js';
import { ensureServerBootstrapToken } from '../auth/bootstrap-token.js';
import {
  createProductionNanoHostSessionDispatch,
  type NanoHostSessionDispatch,
  type NanoHostSessionEffectRequest,
} from '../runtime/nanohost-session-dispatch.js';
import { listWorkerBackendSessions } from '../runtime/worker-backend-session-records.js';
import { listWorkerStorageBindings } from '../runtime/worker-storage-binding-records.js';
import { readDataRootDeploymentId } from '../storage/db.js';
import { readAdmittedTestNanoHost } from './admitted-nanohost.js';
import { createTestAgentSetup, createTestGatewayConfig } from './agent-environment.js';
import { admitTestNativeEnvironmentForRoot } from './native-environment.js';
import { operationRequest } from './operation-request.js';
import { TEST_WORKER_RELEASE_IDENTITY } from './release-identity.js';
import { createTestCoreDb } from './store.js';

const root = process.argv[2] ?? '';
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

const coreDb = createTestCoreDb(root);
const bootstrap = ensureServerBootstrapToken(coreDb);
assert(bootstrap, 'W1 requires a fresh server bootstrap.');
const deploymentId = readDataRootDeploymentId(root);
const identityId = 'nanohost-a';
const imageDigest = process.argv[3] ?? `sha256:${'a'.repeat(64)}`;
const privateRoute = { providerProfileId: 's6-w1-inference', providerModel: 'openai/gpt-5.2' };
const setup = createTestAgentSetup({
  agentId: 'agent_s6_w1',
  imageRef: imageDigest,
  privateRoute,
  requiredCapabilities: [],
});
const nativeStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);

/** Writes authored fixture configuration for the App's normal loaders. */
function writeConfig(relativePath: string, config: object) {
  const path = join(root, 'config', relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config));
}

writeConfig('server.jsonc', {
  schemaVersion: 1,
  mode: 'server',
  defaults: { defaultAgentId: setup.manifest.id },
  nanohost: {
    bind: { host: '127.0.0.1', port: 17672 },
    credentialRef: 's6-w1-fixture',
    credentialSlots: {
      A: { secretPath: join(root, 'w1-token-a'), companionPath: join(root, 'w1-token-a-meta') },
      B: { secretPath: join(root, 'w1-token-b'), companionPath: join(root, 'w1-token-b-meta') },
    },
    deploymentId,
    identityId,
    rendezvousUrl: 'https://localhost:17672',
  },
});
writeConfig('agents/w1.agent.jsonc', setup.manifest);
writeConfig('gateway.jsonc', createTestGatewayConfig({ privateRoute }));
writeConfig('providers/w1.provider.jsonc', {
  schemaVersion: 1,
  id: privateRoute.providerProfileId,
  displayName: 'S6 W1 inference provider',
  kind: 'local',
  defaultModel: privateRoute.providerModel,
  models: [privateRoute.providerModel],
});

let coreApp: ReturnType<typeof createApp>;
// The App owns connection authority. Dispatch only uses it after the App starts serving.
const sessionAuthority = new Proxy({} as ReturnType<typeof getNanoHostTransportSessionAuthority>, {
  get(_target, property) {
    return Reflect.get(getNanoHostTransportSessionAuthority(coreApp), property);
  },
});
const rawDispatch = createProductionNanoHostSessionDispatch({
  coreDb,
  nativeStorage,
  sessionAuthority,
  settlePreparedImage: (input) => settlePreparedNanoHostImage(coreDb, nativeStorage, input),
});

let capturedCreatePayload: Record<string, unknown> | null = null;
let reported = false;

/** Waits for the Rust peer to prepare the exact Volume targets from the original Create. */
async function waitForVolumeSetup() {
  await new Promise<void>((resolve) => {
    let buffer = '';
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      if (buffer.includes('\n')) {
        process.stdin.off('data', onData);
        resolve();
      }
    };
    process.stdin.on('data', onData);
  });
}

const dispatch: NanoHostSessionDispatch = {
  ...rawDispatch,
  ...(rawDispatch.objectExchange
    ? {
        objectExchange: {
          ...rawDispatch.objectExchange,
          async runImageObject(request) {
            if (request.operation === 'image.inspect' && request.spec.operation === 'inspect') {
              return {
                releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
                digest: request.spec.imageDigest ?? imageDigest,
                environmentDefaults: {
                  defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
                  values: {},
                },
                platform: { architecture: 'arm64', os: 'linux' },
                storageLayout: {
                  family: 'openkit-worker',
                  version: '1',
                  uid: process.getuid?.() ?? 1000,
                  gid: process.getgid?.() ?? 1000,
                  workingDirectory: '/tmp/openkit-bootstrap',
                  targets: ['/openkit/threads', '/sandbox', '/workspace'].map((target) => ({
                    target,
                  })),
                },
              };
            }
            return rawDispatch.objectExchange!.runImageObject(request);
          },
        },
      }
    : {}),
  async effect(
    requestOrConnection: object | NanoHostSessionEffectRequest,
    carried?: NanoHostSessionEffectRequest
  ) {
    if (carried) return rawDispatch.effect(requestOrConnection, carried);
    const request = requestOrConnection as NanoHostSessionEffectRequest;
    // This inspect supplies the same fixture facts as the Rust retained-volume setup.
    // Lifecycle effects still use the authenticated NanoHost dispatch.
    if (request.kind === 'image.inspect') {
      return {
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        digest: request.input.imageDigest ?? imageDigest,
        environmentDefaults: {
          defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
          values: {},
        },
        platform: { architecture: 'arm64', os: 'linux' },
        storageLayout: {
          family: 'openkit-worker',
          version: '1',
          uid: process.getuid?.() ?? 1000,
          gid: process.getgid?.() ?? 1000,
          workingDirectory: '/tmp/openkit-bootstrap',
          targets: ['/openkit/threads', '/sandbox', '/workspace'].map((target) => ({ target })),
        },
      };
    }
    if (request.kind === 'sandbox.create' && !capturedCreatePayload) {
      capturedCreatePayload = { ...request.input, requestId: request.requestId };
      process.stdout.write(
        `${JSON.stringify({
          event: 'create-enqueued',
          sandboxId: request.input.sandboxId,
          storage: request.input.storage,
        })}\n`
      );
      await waitForVolumeSetup();
    }
    return rawDispatch.effect(request);
  },
};
coreApp = createApp({
  coreDb,
  dataRoot: root,
  mode: 'server',
  enableNanoHostEnrollment: true,
  nanoHostStorage: nativeStorage,
  nanoHostSessionDispatch: dispatch,
  releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
});

/** Calls the real local App operation and validates its response with the operation contract. */
async function invoke<Id extends OperationId>(
  id: Id,
  input: OperationInput<Id>,
  adminToken?: string
): Promise<OperationOutput<Id>> {
  const definition = OPERATION_DEFINITIONS[id];
  const response = await coreApp.request(
    ...operationRequest(
      id,
      {},
      {
        body: JSON.stringify(input),
        ...(adminToken ? { headers: { authorization: `Bearer ${adminToken}` } } : {}),
      }
    )
  );
  const body: unknown = await response.json();
  const code = body && typeof body === 'object' && 'code' in body ? body.code : undefined;
  const message =
    id !== 'bootstrap.consume' && body && typeof body === 'object' && 'message' in body
      ? body.message
      : undefined;
  assert.equal(
    response.status,
    definition.successStatus,
    [id, code, message].filter(Boolean).join(' ')
  );
  return definition.outputSchema.parse(body) as OperationOutput<Id>;
}

const expiresAt = new Date(Date.now() + 120_000).toISOString();
const admin = await invoke('bootstrap.consume', {
  token: bootstrap.token,
  ownerUserId: allocateEntityId('usr'),
  displayName: 'W1 Fixture Owner',
  email: 's6-w1@example.invalid',
  password: randomUUID(),
  tokenExpiresAt: expiresAt,
});
await invoke('nanohost.enroll', { expiresAt, targetSlot: 'A' }, admin.token);
const workspace = await invoke(
  'workspace.create',
  { requestId: randomUUID(), name: 'S6 W1 Workspace' },
  admin.token
);
const thread = await invoke(
  'thread.create',
  {
    requestId: randomUUID(),
    workspaceId: workspace.id,
    name: 'S6 W1 Thread',
    visibility: 'workspace',
  },
  admin.token
);

/** Reads the original ownership records through their admitted owners. */
function readObservation() {
  const runtimeTarget = nativeStorage.value.owner.readRuntimeTarget(identityId);
  assert.equal(runtimeTarget.state, 'ready');
  return readAdmittedTestNanoHost(coreDb, (sqlite) => ({
    backendSessions: listWorkerBackendSessions({ sqlite }),
    storageBindings: listWorkerStorageBindings(
      { sqlite },
      { workspaceId: workspace.id, authorizeContributor: () => true }
    ),
    runtimeTarget: runtimeTarget.value,
  }));
}

let startedTurn = false;
const server = serve({
  createServer: createSecureServer,
  async fetch(request, env) {
    const response = await coreApp.fetch(request, env);
    const path = new URL(request.url).pathname;
    if (
      path === '/api/nanohost/transport/session/readiness' &&
      response.status === 204 &&
      !startedTurn
    ) {
      startedTurn = true;
      void invoke(
        'task.start',
        {
          workspaceId: workspace.id,
          threadId: thread.id,
          requestId: '019af584-0000-7abc-8123-456789abc001',
          input: 'S6 W1 real Core producer round-trip',
          agentId: setup.manifest.id,
          modelId: setup.manifest.models.preferredLogicalModelId,
        },
        admin.token
      ).catch((error) => console.error('s6-w1 task.start error:', error));
    }
    if (
      path === '/api/nanohost/transport/effects/sandbox.create/result' &&
      !reported &&
      capturedCreatePayload
    ) {
      reported = true;
      const beforeReopen = readObservation();
      const afterReopen = readObservation();
      process.stdout.write(
        `${JSON.stringify({
          event: 'create-observed',
          wireCreatePayload: capturedCreatePayload,
          wireCreateResult: { status: response.status },
          beforeReopen,
          afterReopen,
        })}\n`
      );
    }
    return response;
  },
  hostname: '127.0.0.1',
  port: 0,
  serverOptions: { cert: readFileSync(certFile), key: readFileSync(join(root, 'key.pem')) },
});
await once(server, 'listening');
const address = server.address();
assert(address && typeof address !== 'string');
process.stdout.write(`${JSON.stringify({ port: address.port, deploymentId, identityId })}\n`);
