// Contract: docs/core/vault.md and docs/core/authority.md: Core credential helper HTTP routes
// reauthorize exact declaration, target, session, Policy, and grant per use, project the earlier
// of grant and material expiry, keep SSH private-key signing in Core with fresh Use and linked
// Audit per signature, and never leak secret material.
import { generateKeyPairSync, type KeyObject, verify as verifySignature } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  AgentEnvironmentCredentialDeclarationSchema,
  type AgentEnvironmentPackage,
} from '@openkit/config-schema';
import { canonicalJsonText, workspaceIdForOwner } from '@openkit/protocol';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { loadOpenKitConfig } from '../config/openkit-config.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from '../config/runtime-config.js';
import type { FsStore } from '../lib/store.js';
import { PolicyInterception } from '../policy/interception.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createAppWithLocalIdentity as createApp } from '../test-support/app.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  activateCoreHelperPolicyBinding,
  launchFinalReviewWorker,
} from '../test-support/final-review-worker.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { createVaultGrant, getVaultGrant, revokeVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listVaultUseRecords } from '../vault/vault-use-records.js';
import { createCredentialHelperHandler } from './credential-helper-exchange.js';

function coreHelperSshString(value: string | Buffer): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value) : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function coreHelperPublicBlob(key: KeyObject): Buffer {
  const jwk = key.export({ format: 'jwk' });
  if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519' && jwk.x) {
    return Buffer.concat([
      coreHelperSshString('ssh-ed25519'),
      coreHelperSshString(Buffer.from(jwk.x, 'base64url')),
    ]);
  }
  if (jwk.kty === 'RSA' && jwk.e && jwk.n) {
    const mpint = (value: string) => {
      const bytes = Buffer.from(value, 'base64url');
      return coreHelperSshString(
        bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes
      );
    };
    return Buffer.concat([coreHelperSshString('ssh-rsa'), mpint(jwk.e), mpint(jwk.n)]);
  }
  throw new Error('Unsupported synthetic public key.');
}

function coreHelperVerifySignature(
  encoded: string,
  key: KeyObject,
  data: Buffer,
  flags: number
): void {
  const bytes = Buffer.from(encoded, 'base64');
  expect(bytes.length).toBeGreaterThanOrEqual(8);
  const algorithmLength = bytes.readUInt32BE(0);
  expect(algorithmLength).toBeLessThanOrEqual(bytes.length - 8);
  const algorithm = bytes.subarray(4, 4 + algorithmLength).toString();
  const signatureLength = bytes.readUInt32BE(4 + algorithmLength);
  expect(bytes.length).toBe(8 + algorithmLength + signatureLength);
  expect(
    algorithm === (flags === 0 ? 'ssh-ed25519' : flags === 2 ? 'rsa-sha2-256' : 'rsa-sha2-512')
  ).toBe(true);
  expect(
    verifySignature(
      flags === 0 ? null : flags === 2 ? 'sha256' : 'sha512',
      data,
      key,
      bytes.subarray(8 + algorithmLength)
    )
  ).toBe(true);
}

async function coreHelperCredentialData(
  coreDb: CoreDb,
  turn: ReturnType<FsStore['getTurnById']>,
  launchId: string,
  input: {
    material: string;
    helper?: unknown;
    ssh?: boolean;
    expiresAt?: string | null;
    requiredCapabilities?: AgentEnvironmentPackage['backend']['requiredCapabilities'];
    declarationId?: string;
    sharedVault?: ReturnType<typeof createVaultUnlockState>;
  }
) {
  const workspaceId = workspaceIdForOwner(turn.owner);
  const declarationId = input.declarationId ?? 'core-helper';
  const referenceId = testEntityId(
    'vault',
    input.declarationId === undefined
      ? 'core-helper-reference'
      : `core-helper-reference:${declarationId}`
  );
  const grantId = testEntityId(
    'grant',
    input.declarationId === undefined ? 'core-helper-grant' : `core-helper-grant:${declarationId}`
  );
  const vault =
    input.sharedVault ??
    createVaultUnlockState({
      backendKind: 'encrypted-file',
      storeDir: join(coreDb.dataRoot, 'vault'),
    });
  if (!input.sharedVault) vault.unlock({ masterKey: Buffer.alloc(32, 73) });
  vault.backend().store({
    referenceId,
    material: input.material,
    metadata: { ownerScope: 'workspace', workspaceId },
  });
  await createVaultReference(coreDb, {
    referenceId,
    ownerScope: 'workspace',
    workspaceId,
    displayName: 'Synthetic native helper',
    secretKind: 'opaque',
    backendKind: 'encrypted-file',
  });
  const visibility = input.ssh ? 'external-handle' : 'runtime-token';
  await createVaultGrant(coreDb, {
    grantId,
    vaultReferenceId: referenceId,
    ownerScope: 'workspace',
    workspaceId,
    targetLaunchId: launchId,
    allowedInjectionPaths: [visibility],
    lifetime: 'launch',
    expiresAt: input.expiresAt ?? null,
  });
  const declaration = AgentEnvironmentCredentialDeclarationSchema.parse({
    id: declarationId,
    requirementId: declarationId,
    vaultGrantId: grantId,
    visibility,
    consumer: input.ssh ? 'ssh-agent' : 'credential-helper',
    ...(input.ssh ? {} : { helper: input.helper }),
  });
  const agentSetup = createTestAgentSetup({
    credentialDeclarations: [declaration],
    ...(input.requiredCapabilities === undefined
      ? {}
      : { requiredCapabilities: input.requiredCapabilities }),
  });
  await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
  return { vault, referenceId, grantId, agentSetup };
}

async function coreHelperRefused(response: Response, ...privateValues: string[]): Promise<void> {
  expect(response.status).toBeGreaterThanOrEqual(400);
  const text = await response.text();
  for (const material of privateValues) {
    expect(text.includes(material) || text.includes(JSON.stringify(material).slice(1, -1))).toBe(
      false
    );
  }
}

const coreHelperProcessCases = [
  {
    protocol: 'git',
    helper: { protocol: 'git', scheme: 'https', host: 'opaque-target', path: 'scope' },
    command: {
      protocol: 'git',
      operation: 'get',
      attributes: { protocol: 'https', host: 'opaque-target', path: 'scope' },
    },
    wrong: [
      {
        protocol: 'git',
        operation: 'get',
        attributes: { protocol: 'https', host: 'other-target', path: 'scope' },
      },
      {
        protocol: 'git',
        operation: 'get',
        attributes: { protocol: 'http', host: 'opaque-target', path: 'scope' },
      },
      {
        protocol: 'git',
        operation: 'get',
        attributes: { protocol: 'https', host: 'opaque-target', path: 'other-scope' },
      },
    ],
    credential: { username: 'synthetic-user', password: 'synthetic-git-value' },
    privateValues: ['synthetic-git-value'],
  },
  {
    protocol: 'docker',
    helper: { protocol: 'docker', serverUrl: 'registry-key' },
    command: { protocol: 'docker', operation: 'get', target: 'registry-key' },
    wrong: [{ protocol: 'docker', operation: 'get', target: 'other-registry-key' }],
    credential: { Username: 'synthetic-user', Secret: 'synthetic-docker-value' },
    privateValues: ['synthetic-docker-value'],
  },
  {
    protocol: 'aws',
    helper: { protocol: 'aws' },
    command: { protocol: 'aws', operation: 'get' },
    wrong: [{ protocol: 'docker', operation: 'get', target: 'registry-key' }],
    credential: {
      Version: 1,
      AccessKeyId: 'synthetic-access',
      SecretAccessKey: 'synthetic-aws-value',
      SessionToken: 'synthetic-session-value',
    },
    privateValues: ['synthetic-aws-value', 'synthetic-session-value'],
  },
  {
    protocol: 'kubernetes',
    helper: { protocol: 'kubernetes', apiVersion: 'client.authentication.k8s.io/v1' },
    command: {
      protocol: 'kubernetes',
      operation: 'get',
      apiVersion: 'client.authentication.k8s.io/v1',
      interactive: false,
    },
    wrong: [
      {
        protocol: 'kubernetes',
        operation: 'get',
        apiVersion: 'client.authentication.k8s.io/v1beta1',
        interactive: false,
      },
    ],
    credential: {
      apiVersion: 'client.authentication.k8s.io/v1',
      kind: 'ExecCredential',
      status: { token: 'synthetic-kubernetes-value' },
    },
    privateValues: ['synthetic-kubernetes-value'],
  },
  {
    protocol: 'google',
    helper: {
      protocol: 'google',
      audience: 'synthetic-audience',
      subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
    },
    command: {
      protocol: 'google',
      operation: 'get',
      audience: 'synthetic-audience',
      subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
    },
    wrong: [
      {
        protocol: 'google',
        operation: 'get',
        audience: 'other-audience',
        subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
      },
      {
        protocol: 'google',
        operation: 'get',
        audience: 'synthetic-audience',
        subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
      },
    ],
    credential: {
      version: 1,
      success: true,
      token_type: 'urn:ietf:params:oauth:token-type:id_token',
      id_token: 'synthetic.google.value',
    },
    privateValues: ['synthetic.google.value'],
  },
] as const;

describe('Core credential helpers through the actual App and durable fake-backend session', () => {
  it.each(coreHelperProcessCases)(
    '$protocol reauthorizes exact declaration, target, session and grant on every use',
    async (scenario) => {
      let data!: Awaited<ReturnType<typeof coreHelperCredentialData>>;
      let allow = true;
      const proposals: unknown[] = [];
      const policy = new PolicyInterception({
        id: 'core-helper-policy',
        version: `sha256:${'7'.repeat(64)}`,
        invoke: async ({ proposal }) => {
          proposals.push(proposal);
          return { decision: allow ? 'allow' : 'deny' };
        },
      });
      const material = JSON.stringify(scenario.credential);
      const fixture = await launchFinalReviewWorker(
        `helper-${scenario.protocol}`,
        async (coreDb, _store, turn, launchId) => {
          data = await coreHelperCredentialData(coreDb, turn, launchId, {
            material,
            helper: scenario.helper,
          });
          return {
            agentSetup: data.agentSetup,
            vaultBackend: () => data.vault.backend(),
            policyInterception: () => policy,
          };
        }
      );
      const workspaceDb = createTestWorkspaceDb(
        fixture.coreDb.dataRoot,
        fixture.lineage.workspaceId
      );
      const gatewayConfig = createTestGatewayConfig();
      const runtimeConfigManager = createRuntimeConfigManager({
        dataRoot: fixture.coreDb.dataRoot,
        captureCoverage: fixture.store,
        initialSnapshot: createInMemoryRuntimeConfigSnapshot({
          dataRoot: fixture.coreDb.dataRoot,
          openKitConfig: loadOpenKitConfig(fixture.coreDb.dataRoot),
          agentManifests: [],
          gatewayConfig,
        }),
      });
      const realApp = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.coreDb.dataRoot,
        store: fixture.store,
        runtimeConfigManager,
        turnExecutor: fixture.executor,
        workerControlGateway: fixture.gateway,
        vaultUnlockState: data.vault,
        policyInterception: policy,
        gatewayConfig,
      });
      const credentialHelperHandler = createCredentialHelperHandler({
        gateway: fixture.gateway,
        operations: {
          coreDb: fixture.coreDb,
          dataRoot: fixture.coreDb.dataRoot,
          store: fixture.store,
          runtimeConfigManager,
          turnExecutor: fixture.executor,
          vaultUnlockState: data.vault,
          policyInterception: policy,
          repositoryWorkspaceDb: (workspaceId) =>
            createTestWorkspaceDb(fixture.coreDb.dataRoot, workspaceId),
        },
      });
      const app = new Hono();
      app.post('/api/worker-control/credential-helper', (c) => credentialHelperHandler(c.req.raw));
      app.route('/', realApp);
      const post = (
        command: unknown = scenario.command,
        declarationId = 'core-helper',
        lineage = fixture.lineage,
        token = fixture.token
      ) =>
        app.request('/api/worker-control/credential-helper', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ lineage, declarationId, request: command }),
        });
      const resolve = vi.spyOn(data.vault.backend(), 'resolve');
      const dataRoot = fixture.coreDb.dataRoot;
      try {
        await activateCoreHelperPolicyBinding(fixture, runtimeConfigManager, {
          id: 'core-helper-policy',
          version: `sha256:${'7'.repeat(64)}`,
        });
        const response = await post();
        expect(response.status).toBe(200);
        const reply = await response.json();
        expect(canonicalJsonText(reply.credential) === canonicalJsonText(scenario.credential)).toBe(
          true
        );
        expect(typeof reply.receiptId).toBe('string');
        expect(reply.receiptId.length).toBeGreaterThan(0);
        expect(reply.materialGeneration === 1).toBe(true);
        const resolved = resolve.mock.calls.length;
        for (const wrong of scenario.wrong) {
          await coreHelperRefused(await post(wrong), ...scenario.privateValues);
        }
        await coreHelperRefused(
          await post(scenario.command, 'unadmitted-declaration'),
          ...scenario.privateValues
        );
        await coreHelperRefused(
          await post(scenario.command, 'core-helper', {
            ...fixture.lineage,
            launchId: testEntityId('launch', 'wrong-helper-session'),
          }),
          ...scenario.privateValues
        );
        await coreHelperRefused(
          await post(scenario.command, 'core-helper', fixture.lineage, 'synthetic-invalid-token'),
          ...scenario.privateValues
        );
        expect(resolve.mock.calls.length).toBe(resolved);
        const policyBefore = proposals.length;
        allow = false;
        await coreHelperRefused(await post(), ...scenario.privateValues);
        expect(proposals.length).toBeGreaterThan(policyBefore);
        expect(resolve.mock.calls.length).toBe(resolved);
        allow = true;
        const next = await post();
        expect(next.status).toBe(200);
        expect(
          canonicalJsonText((await next.json()).credential) ===
            canonicalJsonText(scenario.credential)
        ).toBe(true);
        expect(resolve.mock.calls.length).toBe(resolved + 1);
        await revokeVaultGrant(fixture.coreDb, { grantId: data.grantId });
        expect(getVaultGrant(fixture.coreDb, data.grantId)?.status).toBe('revoked');
        await coreHelperRefused(await post(), ...scenario.privateValues);
        expect(resolve.mock.calls.length).toBe(resolved + 1);
        const evidence = JSON.stringify({
          uses: listVaultUseRecords(workspaceDb),
          audits: listWorkspaceAuditEvents(
            workspaceDb,
            fixture.lineage.workspaceId,
            fixture.coreDb
          ),
          proposals,
        });
        for (const value of scenario.privateValues) expect(evidence.includes(value)).toBe(false);
      } finally {
        resolve.mockRestore();
        closeTestCoreDb(workspaceDb);
        await fixture.dispose();
        data.vault.lock();
        await shutdownControlStoreWorkerClient();
        rmSync(dataRoot, { force: true, recursive: true });
      }
    }
  );

  it.each(['grant', 'material'] as const)(
    'projects the earlier known %s expiry and refuses its expired boundary',
    async (earlier) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const first = new Date(Date.now() + 60_000).toISOString();
      const second = new Date(Date.now() + 120_000).toISOString();
      const grantExpiry = earlier === 'grant' ? first : second;
      const materialExpiry = earlier === 'material' ? first : second;
      const credential = {
        Version: 1,
        AccessKeyId: 'synthetic-access',
        SecretAccessKey: 'synthetic-expiry-value',
        Expiration: materialExpiry,
      };
      const material = JSON.stringify(credential);
      let data!: Awaited<ReturnType<typeof coreHelperCredentialData>>;
      const policy = new PolicyInterception({
        id: 'core-helper-expiry-policy',
        version: `sha256:${'8'.repeat(64)}`,
        invoke: async () => ({ decision: 'allow' }),
      });
      const fixture = await launchFinalReviewWorker(
        `helper-expiry-${earlier}`,
        async (coreDb, _store, turn, launchId) => {
          data = await coreHelperCredentialData(coreDb, turn, launchId, {
            material,
            helper: { protocol: 'aws' },
            expiresAt: grantExpiry,
          });
          return {
            agentSetup: data.agentSetup,
            vaultBackend: () => data.vault.backend(),
            policyInterception: () => policy,
          };
        }
      );
      const gatewayConfig = createTestGatewayConfig();
      const runtimeConfigManager = createRuntimeConfigManager({
        dataRoot: fixture.coreDb.dataRoot,
        captureCoverage: fixture.store,
        initialSnapshot: createInMemoryRuntimeConfigSnapshot({
          dataRoot: fixture.coreDb.dataRoot,
          openKitConfig: loadOpenKitConfig(fixture.coreDb.dataRoot),
          agentManifests: [],
          gatewayConfig,
        }),
      });
      const realApp = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.coreDb.dataRoot,
        store: fixture.store,
        runtimeConfigManager,
        turnExecutor: fixture.executor,
        workerControlGateway: fixture.gateway,
        vaultUnlockState: data.vault,
        policyInterception: policy,
        gatewayConfig,
      });
      const credentialHelperHandler = createCredentialHelperHandler({
        gateway: fixture.gateway,
        operations: {
          coreDb: fixture.coreDb,
          dataRoot: fixture.coreDb.dataRoot,
          store: fixture.store,
          runtimeConfigManager,
          turnExecutor: fixture.executor,
          vaultUnlockState: data.vault,
          policyInterception: policy,
          repositoryWorkspaceDb: (workspaceId) =>
            createTestWorkspaceDb(fixture.coreDb.dataRoot, workspaceId),
        },
      });
      const app = new Hono();
      app.post('/api/worker-control/credential-helper', (c) => credentialHelperHandler(c.req.raw));
      app.route('/', realApp);
      const post = () =>
        app.request('/api/worker-control/credential-helper', {
          method: 'POST',
          headers: { authorization: `Bearer ${fixture.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            lineage: fixture.lineage,
            declarationId: 'core-helper',
            request: { protocol: 'aws', operation: 'get' },
          }),
        });
      const dataRoot = fixture.coreDb.dataRoot;
      try {
        const response = await post();
        expect(response.status).toBe(200);
        const reply = await response.json();
        expect(Date.parse(reply.credential.Expiration)).toBe(Date.parse(first));
        vi.setSystemTime(new Date(first));
        await coreHelperRefused(await post(), 'synthetic-expiry-value');
      } finally {
        await fixture.dispose();
        data.vault.lock();
        vi.useRealTimers();
        await shutdownControlStoreWorkerClient();
        rmSync(dataRoot, { force: true, recursive: true });
      }
    }
  );

  it.each([
    { algorithm: 'ed25519', flags: 0 },
    { algorithm: 'rsa', flags: 2 },
    { algorithm: 'rsa', flags: 4 },
  ] as const)(
    'keeps $algorithm/$flags signing in Core with fresh Use and linked Audit per signature',
    async ({ algorithm, flags }) => {
      const pair =
        algorithm === 'ed25519'
          ? generateKeyPairSync('ed25519')
          : generateKeyPairSync('rsa', { modulusLength: 2048 });
      const material = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
      const keyBlob = coreHelperPublicBlob(pair.publicKey).toString('base64');
      const other =
        algorithm === 'ed25519'
          ? generateKeyPairSync('ed25519')
          : generateKeyPairSync('rsa', { modulusLength: 2048 });
      const wrongKey = coreHelperPublicBlob(other.publicKey).toString('base64');
      let data!: Awaited<ReturnType<typeof coreHelperCredentialData>>;
      let allow = true;
      const proposals: unknown[] = [];
      const policy = new PolicyInterception({
        id: 'core-helper-sign-policy',
        version: `sha256:${'9'.repeat(64)}`,
        invoke: async ({ proposal }) => {
          proposals.push(proposal);
          return { decision: allow ? 'allow' : 'deny' };
        },
      });
      const fixture = await launchFinalReviewWorker(
        `helper-sign-${algorithm}-${flags}`,
        async (coreDb, _store, turn, launchId) => {
          data = await coreHelperCredentialData(coreDb, turn, launchId, {
            material,
            ssh: true,
          });
          return {
            agentSetup: data.agentSetup,
            vaultBackend: () => data.vault.backend(),
            policyInterception: () => policy,
          };
        }
      );
      const workspaceDb = createTestWorkspaceDb(
        fixture.coreDb.dataRoot,
        fixture.lineage.workspaceId
      );
      const gatewayConfig = createTestGatewayConfig();
      const runtimeConfigManager = createRuntimeConfigManager({
        dataRoot: fixture.coreDb.dataRoot,
        captureCoverage: fixture.store,
        initialSnapshot: createInMemoryRuntimeConfigSnapshot({
          dataRoot: fixture.coreDb.dataRoot,
          openKitConfig: loadOpenKitConfig(fixture.coreDb.dataRoot),
          agentManifests: [],
          gatewayConfig,
        }),
      });
      const realApp = createApp({
        coreDb: fixture.coreDb,
        dataRoot: fixture.coreDb.dataRoot,
        store: fixture.store,
        runtimeConfigManager,
        turnExecutor: fixture.executor,
        workerControlGateway: fixture.gateway,
        vaultUnlockState: data.vault,
        policyInterception: policy,
        gatewayConfig,
      });
      const credentialHelperHandler = createCredentialHelperHandler({
        gateway: fixture.gateway,
        operations: {
          coreDb: fixture.coreDb,
          dataRoot: fixture.coreDb.dataRoot,
          store: fixture.store,
          runtimeConfigManager,
          turnExecutor: fixture.executor,
          vaultUnlockState: data.vault,
          policyInterception: policy,
          repositoryWorkspaceDb: (workspaceId) =>
            createTestWorkspaceDb(fixture.coreDb.dataRoot, workspaceId),
        },
      });
      const app = new Hono();
      app.post('/api/worker-control/credential-helper', (c) => credentialHelperHandler(c.req.raw));
      app.route('/', realApp);
      const post = (request: unknown) =>
        app.request('/api/worker-control/credential-helper', {
          method: 'POST',
          headers: { authorization: `Bearer ${fixture.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ lineage: fixture.lineage, declarationId: 'core-helper', request }),
        });
      const signData = Buffer.from('synthetic signing input');
      const command = {
        protocol: 'ssh-agent',
        operation: 'sign',
        keyBlob,
        data: signData.toString('base64'),
        flags,
      };
      const resolve = vi.spyOn(data.vault.backend(), 'resolve');
      const dataRoot = fixture.coreDb.dataRoot;
      try {
        await activateCoreHelperPolicyBinding(fixture, runtimeConfigManager, {
          id: 'core-helper-sign-policy',
          version: `sha256:${'9'.repeat(64)}`,
        });
        const identities = await post({ protocol: 'ssh-agent', operation: 'identities' });
        expect(identities.status).toBe(200);
        const list = await identities.json();
        expect(Array.isArray(list.identities)).toBe(true);
        expect(list.identities.length).toBe(1);
        expect(list.identities[0].keyBlob === keyBlob).toBe(true);
        expect(typeof list.identities[0].comment).toBe('string');
        const beforeDeniedList = resolve.mock.calls.length;
        allow = false;
        await coreHelperRefused(
          await post({ protocol: 'ssh-agent', operation: 'identities' }),
          material
        );
        expect(resolve.mock.calls.length).toBe(beforeDeniedList);
        allow = true;
        await coreHelperRefused(await post({ ...command, keyBlob: wrongKey }), material);
        for (const refusedFlags of algorithm === 'rsa' ? [0, 1, 6, 8] : [1, 2, 4, 6, 8]) {
          await coreHelperRefused(await post({ ...command, flags: refusedFlags }), material);
        }
        for (let index = 0; index < 2; index += 1) {
          const before = new Set(listVaultUseRecords(workspaceDb).map((use) => use.useId));
          const resolutions = resolve.mock.calls.length;
          const policyBefore = proposals.length;
          const response = await post(command);
          expect(response.status).toBe(200);
          const reply = await response.json();
          expect(typeof reply.receiptId).toBe('string');
          expect(reply.receiptId.length).toBeGreaterThan(0);
          expect(reply.materialGeneration === 1).toBe(true);
          expect(typeof reply.signature).toBe('string');
          coreHelperVerifySignature(reply.signature, pair.publicKey, signData, flags);
          expect(resolve.mock.calls.length).toBe(resolutions + 1);
          expect(proposals.length).toBeGreaterThan(policyBefore);
          const added = listVaultUseRecords(workspaceDb).filter((use) => !before.has(use.useId));
          expect(added.length).toBe(1);
          const use = added[0]!;
          expect(use.vaultReferenceId === data.referenceId).toBe(true);
          expect(use.grantId === data.grantId).toBe(true);
          expect(use.launchId === fixture.launchId).toBe(true);
          expect(use.outcome === 'succeeded').toBe(true);
          expect(use.materialVersion === 1).toBe(true);
          expect(use.planId).toBeTruthy();
          const audits = listWorkspaceAuditEvents(
            workspaceDb,
            fixture.lineage.workspaceId,
            fixture.coreDb
          );
          expect(audits.some((audit) => audit.id === use.auditEventId)).toBe(true);
          const evidence = JSON.stringify({
            uses: listVaultUseRecords(workspaceDb),
            audits,
            proposals,
            worker: fixture.backend.lastContext,
            package: fixture.backend.lastPackage,
            reply,
          });
          expect(
            evidence.includes(material) || evidence.includes(JSON.stringify(material).slice(1, -1))
          ).toBe(false);
        }
        const resolved = resolve.mock.calls.length;
        await revokeVaultGrant(fixture.coreDb, { grantId: data.grantId });
        await coreHelperRefused(await post(command), material);
        expect(resolve.mock.calls.length).toBe(resolved);
      } finally {
        resolve.mockRestore();
        closeTestCoreDb(workspaceDb);
        await fixture.dispose();
        data.vault.lock();
        await shutdownControlStoreWorkerClient();
        rmSync(dataRoot, { force: true, recursive: true });
      }
    }
  );
});
