import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { getRequestListener } from '@hono/node-server';
import type {
  PrepareWorkerEnvironmentRequest,
  WorkerEnvironmentImageDeclaration,
} from '@openkit/app-api-schemas';
import {
  PrepareWorkerEnvironmentRequestSchema,
  WORKER_ENVIRONMENT_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import {
  type AuthoredAgentConfig,
  EMPTY_BUILD_CONTEXT_DIGEST,
  EMPTY_BUILD_CONTEXT_REF,
} from '@openkit/config-schema';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import type { Actor } from '../auth/identity.js';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { FsStore, quickChatWorkspaceIdForUser } from '../lib/store.js';
import * as journalOwner from '../runtime/core-journal-owner.js';
import {
  decodeExecutionJournalInvocation,
  readExecutionJournalInvocation,
} from '../runtime/execution-journal.js';
import { commandInputHash, IdempotencyKeyConflictError } from '../runtime/idempotent-command.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import {
  createWorkerEnvironmentRuntimeEffects,
  type WorkerEnvironmentRuntimeEffects,
} from '../runtime/worker-environment-runtime-effects.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { provePreparationRowAbsent } from '../storage/test-support/nanohost-placement-witness.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { closeTestCoreDb, createTestCoreDb, createTestStore } from '../test-support/store.js';
import { createWorkerEnvironmentOperationImplementations } from './worker-environment-operation-implementations.js';
import { WorkerEnvironmentOperationError } from './worker-environment-operations.js';
import {
  createWorkerEnvironmentPreparation,
  readWorkerEnvironmentTargetManifest,
} from './worker-environment-preparation.js';

const actor: Actor = {
  kind: 'token',
  tokenId: 'token_admin',
  tokenScope: 'server-admin',
  tokenWorkspaceIds: [],
  userId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
};
const timestamp = '2026-09-11T01:02:03.000Z';
const storageRef = 'wst_00000000-0000-7b39-9ec2-cb19893c9f63';
const imageDigest = `sha256:${'b'.repeat(64)}`;
const layoutDigest = `sha256:${'c'.repeat(64)}`;
const dataRoots: string[] = [];
const coreDbs: ReturnType<typeof createTestCoreDb>[] = [];

afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const coreDb of coreDbs.splice(0)) closeTestCoreDb(coreDb);
  for (const dataRoot of dataRoots.splice(0)) rmSync(dataRoot, { force: true, recursive: true });
});

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function manifest(): AuthoredAgentConfig {
  return {
    displayName: 'Worker Agent',
    id: 'agent_worker',
    models: {
      allowedLogicalModelIds: ['reasoning'],
      preferredLogicalModelId: 'reasoning',
    },
    requiredFeatures: [],
    runtime: {
      adapter: 'codex',
      binaries: [{ id: 'worker-shim', path: '/usr/local/bin/openkit-worker-shim' }],
      image: {
        kind: 'reference',
        pullPolicy: 'if-not-present',
        ref: 'registry.example.com/openkit/worker:old',
      },
      kind: 'codex',
      version: '1',
    },
    schemaVersion: 1,
  };
}

function buildDeclaration(): WorkerEnvironmentImageDeclaration {
  const content = 'FROM scratch\n# Public fixture: ' + 'gh' + 'p_publicFixture ' + 's' + 'k-Latn\n';
  return {
    arguments: { ZETA: 'last', ALPHA: 'first' },
    contextDigest: EMPTY_BUILD_CONTEXT_DIGEST,
    contextRef: EMPTY_BUILD_CONTEXT_REF,
    egress: [{ host: 'registry.example.com', port: 443 }],
    input: { content, digest: sha256(content), kind: 'dockerfile' },
    kind: 'build',
    layerLimit: 8,
    outputLimitBytes: 1_000_000,
    timeLimitSeconds: 120,
  };
}

function referenceDeclaration(
  ref = 'registry.example.com/openkit/worker:new'
): WorkerEnvironmentImageDeclaration {
  return { kind: 'reference', pullPolicy: 'if-not-present', ref };
}

async function createFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-environment-preparation-'));
  dataRoots.push(dataRoot);
  const store = createTestStore({ dataRoot });
  const coreDb = createTestCoreDb(dataRoot);
  coreDbs.push(coreDb);
  const workspace = await store.ensureQuickChatWorkspace(actor.userId);
  const thread = await store.createThread(
    workspace.id,
    'Administration',
    testEntityId('th', 'thread_admin'),
    'administration',
    { privateOwnerUserId: actor.userId, visibility: 'private' }
  );
  const agentManifest = manifest();
  const content = JSON.stringify(agentManifest);
  const configuration = {
    expectedRevision: sha256(content),
    fileId: 'agents/worker.agent.jsonc',
  } as const;
  const state = {
    administrator: true,
    affectedRevision: 7,
    configRevision: configuration.expectedRevision as string,
    privateHome: true,
  };
  const order: string[] = [];
  const runtimeEffects: WorkerEnvironmentRuntimeEffects = {
    inspectImage: vi.fn(),
    inspectStorage: vi.fn(),
    prepareImage: vi.fn(async (input) => {
      order.push('prepare');
      if (input.authorize().kind !== 'valid') throw new Error('authorization lost');
      return {
        imageDigest,
        environmentDefaults: {
          defaultsDigest: sha256(
            JSON.stringify({ CANARY_DEFAULT: 'must-not-publish-before-confirmation' })
          ),
          values: { CANARY_DEFAULT: 'must-not-publish-before-confirmation' },
        },
        layout: {
          family: 'openkit-worker',
          gid: 1000,
          platform: { architecture: 'arm64', os: 'linux' },
          targets: [{ target: '/workspace' }, { target: '/sandbox' }],
          uid: 1000,
          version: '1',
          workingDirectory: '/workspace',
        },
        layoutDigest,
      };
    }),
    purgeStorage: vi.fn(),
    recoverImageEffect: vi.fn(async () => {
      order.push('recover');
      return { imageDigest };
    }),
  };

  const createService = (serviceStore = store) =>
    createWorkerEnvironmentPreparation({
      coreDb,
      readPolicy: () => undefined,
      authorizePrivateHome: ({ actor: current, workspaceId }) =>
        state.privateHome &&
        current.userId === actor.userId &&
        workspaceId === quickChatWorkspaceIdForUser(actor.userId),
      configFilesForActor: () => ({
        readFile: () => ({
          content,
          file: {
            exists: true,
            id: configuration.fileId,
            kind: 'agent' as const,
            path: configuration.fileId,
            revision: state.configRevision,
            updatedAt: timestamp,
          },
        }),
      }),
      deriveAffectedStorage: ({ replaceNow }) =>
        replaceNow ? [{ expectedRevision: state.affectedRevision, storageRef }] : [],
      now: () => timestamp,
      privateWorkspaceIdForUser: quickChatWorkspaceIdForUser,
      requireCurrentAdministrator: () => {
        if (!state.administrator) throw new Error('administrator authority is unavailable');
      },
      runtimeEffects,
      store: serviceStore,
    });

  return {
    configuration,
    coreDb,
    createService,
    dataRoot,
    order,
    runtimeEffects,
    state,
    store,
    thread,
    workspace,
  };
}

function prepareRequest(
  threadId: string,
  configuration: { readonly expectedRevision: string; readonly fileId: string },
  declaration: WorkerEnvironmentImageDeclaration = referenceDeclaration(),
  requestId = randomUUID()
): Extract<PrepareWorkerEnvironmentRequest, { readonly mode: 'prepare' }> {
  return {
    administrationThreadId: threadId,
    configuration,
    declaration,
    mode: 'prepare',
    replaceNow: null,
    requestId,
    target: { agentId: 'agent_worker', kind: 'agent' },
  };
}

describe('Worker environment preparation', () => {
  it('allows confirmation preparation for an already selected image whose defaults still need admission', async () => {
    const fixture = await createFixture();
    const request = prepareRequest(
      fixture.thread.id,
      fixture.configuration,
      manifest().runtime.image as WorkerEnvironmentImageDeclaration
    );
    const result = await fixture.createService().prepare({ actor }, request);
    expect(fixture.runtimeEffects.prepareImage).toHaveBeenCalledTimes(1);
    expect(result.image.environmentDefaults?.classification).toBe('unadmitted');
    expect(result.activationConfirmation).toContain(
      result.image.environmentDefaults!.defaultsDigest
    );
    expect(JSON.stringify(fixture.store.listArtifacts(fixture.workspace.id))).not.toContain(
      'must-not-publish-before-confirmation'
    );
  });

  it('persists canonical A and B Artifacts and reads them after an FsStore restart', async () => {
    const fixture = await createFixture();
    const request = prepareRequest(fixture.thread.id, fixture.configuration, buildDeclaration());
    request.replaceNow = {
      prompt: 'Check hf_publicFixture exactly.',
      threadId: 'th_00000000-0000-7dc4-8f6f-c2ba445ba465',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    const response = await fixture.createService().prepare({ actor }, request);

    expect(response.image.environmentDefaults).toEqual({
      names: ['CANARY_DEFAULT'],
      classification: 'unadmitted',
      defaultsDigest: sha256(
        JSON.stringify({ CANARY_DEFAULT: 'must-not-publish-before-confirmation' })
      ),
    });
    expect(JSON.stringify(response)).not.toContain('must-not-publish-before-confirmation');
    expect(JSON.stringify(fixture.store.listArtifacts(fixture.workspace.id))).not.toContain(
      'must-not-publish-before-confirmation'
    );
    expect(response.activationConfirmation).toContain(response.image.digest);
    expect(response.activationConfirmation).toContain(
      response.image.environmentDefaults!.defaultsDigest
    );
    expect(response.activationConfirmation).toContain(response.resolvedCandidate.artifactId);
    expect(fixture.store.listArtifacts(fixture.workspace.id)).toHaveLength(2);
    expect(fixture.runtimeEffects.prepareImage).toHaveBeenCalledWith(
      expect.objectContaining({
        candidate: response.authoredCandidate,
        image: expect.objectContaining({
          argumentsDigest: sha256(JSON.stringify({ ALPHA: 'first', ZETA: 'last' })),
          kind: 'build',
        }),
      })
    );
    const restarted = new FsStore({ dataRoot: fixture.dataRoot });
    const read = fixture
      .createService(restarted)
      .readResolved({ actor }, response.resolvedCandidate);
    expect(read).toMatchObject({
      authored: { declaration: request.declaration, replaceNow: request.replaceNow },
      authoredCandidate: response.authoredCandidate,
      resolved: { authoredCandidate: response.authoredCandidate, replaceNow: request.replaceNow },
      resolvedCandidate: response.resolvedCandidate,
      threadId: fixture.thread.id,
      workspaceId: fixture.workspace.id,
    });
    for (const reference of [response.authoredCandidate, response.resolvedCandidate]) {
      const artifact = restarted.getArtifact(fixture.workspace.id, reference.artifactId);
      expect(artifact.contentDigest).toBe(reference.contentDigest);
      expect(sha256(artifact.content.body)).toBe(reference.contentDigest);
      expect(artifact.content.body).toBe(
        fixture.store.getArtifact(fixture.workspace.id, reference.artifactId).content.body
      );
    }
    expect(restarted.listThreadTurns(fixture.workspace.id, fixture.thread.id)).toEqual([
      expect.objectContaining({ status: 'completed' }),
    ]);
  });

  it('replays an identical command and conflicts when its request id names different input', async () => {
    const fixture = await createFixture();
    const request = prepareRequest(fixture.thread.id, fixture.configuration);
    const service = fixture.createService();
    const first = await service.prepare({ actor }, request);
    const repeated = await service.prepare({ actor }, request);

    expect(repeated).toEqual(first);
    expect(fixture.runtimeEffects.prepareImage).toHaveBeenCalledTimes(1);
    await expect(
      service.prepare(
        { actor },
        { ...request, declaration: referenceDeclaration('registry.example.com/worker:other') }
      )
    ).rejects.toBeInstanceOf(IdempotencyKeyConflictError);
  });

  it('replays prior-mode receipts through both split operations with byte-identical normalization and cross-operation conflicts', async () => {
    const fixture = await createFixture();
    const service = fixture.createService();
    const implementations = createWorkerEnvironmentOperationImplementations({
      operations: null,
      prepare: service.prepare,
    });
    const context = {
      kind: 'public',
      actor,
      actorRef: { kind: 'user', id: actor.userId },
      scope: { kind: 'server' },
    } as const;
    const priorPrepare = prepareRequest(fixture.thread.id, fixture.configuration);
    const first = await service.prepare({ actor }, priorPrepare);
    const priorRecover = {
      administrationThreadId: fixture.thread.id,
      mode: 'recover' as const,
      recoverFrom: first.authoredCandidate,
      requestId: randomUUID(),
    };
    const recovered = await service.prepare({ actor }, priorRecover);
    const before = fixture.store.listArtifacts(fixture.workspace.id);
    const beforeTurns = fixture.store.listThreadTurns(fixture.workspace.id, fixture.thread.id);
    fixture.order.length = 0;
    for (const [operation, prior, expected] of [
      ['worker-environment.prepare', priorPrepare, first],
      ['worker-environment.recover', priorRecover, recovered],
    ] as const) {
      const { mode: _mode, ...publicInput } = prior;
      const parsed =
        WORKER_ENVIRONMENT_OPERATION_DEFINITIONS[operation].inputSchema.parse(publicInput);
      const normalized = PrepareWorkerEnvironmentRequestSchema.parse({
        ...parsed,
        mode: prior.mode,
      });
      expect(JSON.stringify(normalized)).toBe(JSON.stringify(prior));
      expect(commandInputHash(normalized)).toBe(commandInputHash(prior));
      const result =
        operation === 'worker-environment.prepare'
          ? await implementations[operation](
              WORKER_ENVIRONMENT_OPERATION_DEFINITIONS[operation].inputSchema.parse(publicInput),
              context
            )
          : await implementations[operation](
              WORKER_ENVIRONMENT_OPERATION_DEFINITIONS[operation].inputSchema.parse(publicInput),
              context
            );
      expect(result).toEqual(expected);
    }
    await expect(
      implementations['worker-environment.recover'](
        {
          administrationThreadId: fixture.thread.id,
          recoverFrom: first.authoredCandidate,
          requestId: priorPrepare.requestId,
        },
        context
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });
    await expect(
      implementations['worker-environment.prepare'](
        { ...priorPrepare, requestId: priorRecover.requestId },
        context
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });
    expect(fixture.order).toEqual([]);
    expect(fixture.store.listArtifacts(fixture.workspace.id)).toEqual(before);
    expect(fixture.store.listThreadTurns(fixture.workspace.id, fixture.thread.id)).toEqual(
      beforeTurns
    );
  });

  it('recovers only the retained result on a fresh causation Turn without rewriting A history', async () => {
    const fixture = await createFixture();
    const initialRequest = prepareRequest(fixture.thread.id, fixture.configuration, {
      kind: 'reference',
      pullPolicy: 'never',
      ref: imageDigest,
    });
    vi.mocked(fixture.runtimeEffects.prepareImage).mockRejectedValueOnce(
      new Error('lost response')
    );
    await expect(fixture.createService().prepare({ actor }, initialRequest)).rejects.toMatchObject({
      code: 'effect_failed',
    });
    const authoredArtifact = fixture.store.listArtifacts(fixture.workspace.id)[0]!;
    expect(fixture.store.listArtifacts(fixture.workspace.id)).toHaveLength(1);
    expect(authoredArtifact.origin.kind).toBe('turn-output');
    if (authoredArtifact.origin.kind !== 'turn-output') throw new Error('unexpected origin');
    const recoveryThread = await fixture.store.createThread(
      fixture.workspace.id,
      'Recovery',
      testEntityId('th', 'thread_recovery'),
      'administration',
      { privateOwnerUserId: actor.userId, visibility: 'private' }
    );
    const recoveryRequestId = randomUUID();
    const recoveryRequest = {
      administrationThreadId: recoveryThread.id,
      mode: 'recover' as const,
      recoverFrom: {
        artifactId: authoredArtifact.id,
        artifactVersion: 1 as const,
        contentDigest: authoredArtifact.contentDigest,
      },
      requestId: recoveryRequestId,
    };
    expect(
      fixture.store.getTurn(fixture.workspace.id, fixture.thread.id, authoredArtifact.origin.turnId)
        .status
    ).toBe('failed');
    fixture.order.length = 0;
    const response = await fixture.createService().prepare({ actor }, recoveryRequest);

    expect(fixture.order).toEqual(['recover', 'prepare']);
    expect(fixture.runtimeEffects.recoverImageEffect).toHaveBeenCalledWith({
      candidate: recoveryRequest.recoverFrom,
      image: initialRequest.declaration,
      operation: 'image.acquire',
    });
    const resolved = fixture.store.getArtifact(
      fixture.workspace.id,
      response.resolvedCandidate.artifactId
    );
    expect(resolved.origin).toMatchObject({
      kind: 'turn-output',
      requestId: recoveryRequestId,
      threadId: recoveryThread.id,
    });
    expect(
      fixture.store.getTurn(fixture.workspace.id, fixture.thread.id, authoredArtifact.origin.turnId)
        .status
    ).toBe('failed');
    expect(fixture.store.listThreadItems(fixture.workspace.id, recoveryThread.id)).toContainEqual(
      expect.objectContaining({ causationId: initialRequest.requestId, type: 'status' })
    );
  });

  it('refuses a busy direct Thread before creating artifacts or dispatching effects', async () => {
    const fixture = await createFixture();
    await fixture.store.createTurn(
      fixture.workspace.id,
      fixture.thread.id,
      'Existing administration work',
      { kind: 'user', id: actor.userId }
    );

    await expect(
      fixture
        .createService()
        .prepare({ actor }, prepareRequest(fixture.thread.id, fixture.configuration))
    ).rejects.toMatchObject({ code: 'thread_busy' });
    expect(fixture.store.listArtifacts(fixture.workspace.id)).toEqual([]);
    expect(fixture.runtimeEffects.prepareImage).not.toHaveBeenCalled();
  });

  it('refuses B publication when administrator or private-home authority is revoked', async () => {
    const fixture = await createFixture();
    vi.mocked(fixture.runtimeEffects.prepareImage).mockImplementationOnce(async (input) => {
      expect(input.authorize().kind).toBe('valid');
      fixture.state.administrator = false;
      return {
        imageDigest,
        layout: {
          family: 'openkit-worker',
          gid: 1000,
          platform: { architecture: 'arm64', os: 'linux' },
          targets: [{ target: '/workspace' }],
          uid: 1000,
          version: '1',
          workingDirectory: '/workspace',
        },
        layoutDigest,
      };
    });
    await expect(
      fixture
        .createService()
        .prepare({ actor }, prepareRequest(fixture.thread.id, fixture.configuration))
    ).rejects.toThrow('administrator authority');
    expect(fixture.store.listArtifacts(fixture.workspace.id)).toHaveLength(1);

    fixture.state.administrator = true;
    fixture.state.privateHome = false;
    const authored = fixture.store.listArtifacts(fixture.workspace.id)[0]!;
    expect(() =>
      fixture
        .createService()
        .readResolved(
          { actor },
          { artifactId: authored.id, artifactVersion: 1, contentDigest: authored.contentDigest }
        )
    ).toThrow();
  });

  it('rechecks the exact affected storage revisions after image preparation', async () => {
    const fixture = await createFixture();
    const request = {
      ...prepareRequest(fixture.thread.id, fixture.configuration),
      replaceNow: {
        prompt: 'Continue with the prepared environment',
        threadId: testEntityId('th', 'thread_product'),
        workspaceId: testEntityId('ws', 'workspace_product'),
      },
    };
    vi.mocked(fixture.runtimeEffects.prepareImage).mockImplementationOnce(async (input) => {
      expect(input.authorize().kind).toBe('valid');
      fixture.state.affectedRevision = 8;
      return {
        imageDigest,
        layout: {
          family: 'openkit-worker',
          gid: 1000,
          platform: { architecture: 'arm64', os: 'linux' },
          targets: [{ target: '/workspace' }],
          uid: 1000,
          version: '1',
          workingDirectory: '/workspace',
        },
        layoutDigest,
      };
    });

    await expect(fixture.createService().prepare({ actor }, request)).rejects.toMatchObject({
      code: 'revision_conflict',
    });
    expect(fixture.store.listArtifacts(fixture.workspace.id)).toHaveLength(1);
  });

  it('publishes on the actual private Assistant Turn without terminalizing it', async () => {
    const fixture = await createFixture();
    const turn = await fixture.store.createTurn(
      fixture.workspace.id,
      fixture.thread.id,
      'Internal administration request',
      { kind: 'user', id: actor.userId }
    );
    const response = await fixture
      .createService()
      .prepare(
        { actor, administrationTurnId: turn.id },
        prepareRequest(fixture.thread.id, fixture.configuration)
      );
    const resolved = fixture.store.getArtifact(
      fixture.workspace.id,
      response.resolvedCandidate.artifactId
    );

    expect(resolved.origin).toMatchObject({ threadId: fixture.thread.id, turnId: turn.id });
    expect(fixture.store.getTurn(fixture.workspace.id, fixture.thread.id, turn.id).status).toBe(
      'running'
    );
  });

  it('rejects a mismatched Dockerfile digest before durable or external effects', async () => {
    const fixture = await createFixture();
    const declaration = buildDeclaration();
    if (declaration.kind !== 'build') throw new Error('unexpected declaration');

    await expect(
      fixture.createService().prepare(
        { actor },
        prepareRequest(fixture.thread.id, fixture.configuration, {
          ...declaration,
          input: { ...declaration.input, digest: `sha256:${'d'.repeat(64)}` },
        })
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fixture.store.listThreadTurns(fixture.workspace.id, fixture.thread.id)).toEqual([]);
    expect(fixture.store.listArtifacts(fixture.workspace.id)).toEqual([]);
    expect(fixture.runtimeEffects.prepareImage).not.toHaveBeenCalled();
  });

  it('preserves a runtime recovery-required result and terminalizes its direct Turn', async () => {
    const fixture = await createFixture();
    vi.mocked(fixture.runtimeEffects.prepareImage).mockRejectedValueOnce(
      new WorkerEnvironmentOperationError('recovery_required', 'settlement persistence deferred')
    );

    await expect(
      fixture
        .createService()
        .prepare({ actor }, prepareRequest(fixture.thread.id, fixture.configuration))
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(fixture.store.listThreadTurns(fixture.workspace.id, fixture.thread.id)).toEqual([
      expect.objectContaining({ status: 'failed' }),
    ]);
  });

  it('rejects a stale manifest revision before Artifact or image effects', async () => {
    const fixture = await createFixture();
    fixture.state.configRevision = `sha256:${'d'.repeat(64)}`;
    expect(() =>
      readWorkerEnvironmentTargetManifest(
        {
          readFile: () => ({
            content: JSON.stringify(manifest()),
            file: {
              exists: true,
              id: fixture.configuration.fileId,
              kind: 'agent',
              path: fixture.configuration.fileId,
              revision: fixture.state.configRevision,
              updatedAt: timestamp,
            },
          }),
        },
        {
          configuration: fixture.configuration,
          target: { agentId: 'agent_worker', kind: 'agent' },
        }
      )
    ).toThrow();
    await expect(
      fixture
        .createService()
        .prepare({ actor }, prepareRequest(fixture.thread.id, fixture.configuration))
    ).rejects.toMatchObject({ code: 'revision_conflict' });
    expect(fixture.store.listArtifacts(fixture.workspace.id)).toEqual([]);
    expect(fixture.runtimeEffects.prepareImage).not.toHaveBeenCalled();
  });
});

// Append to existing worker-environment-preparation.test.ts and reuse its owner fixture.
// E7 final effect guard only; this does not prove trusted N1 entry selection.
describe('E7 environment effect boundary', () => {
  it.each([
    { operation: 'prepare', executionAgentId: 'assistant' },
    { operation: 'recover', executionAgentId: 'assistant' },
    { operation: 'prepare', executionAgentId: 'security-investigation' },
    { operation: 'recover', executionAgentId: 'security-investigation' },
  ] as const)(
    '$operation in actual $executionAgentId Turn',
    async ({ operation, executionAgentId }) => {
      const f = await createFixture();
      const service = f.createService();
      // Recovery must cross the backend, not reuse an already resolved candidate.
      // An injected lost response leaves genuine authored-only state through its owner.
      let seed: { artifactId: string; artifactVersion: 1; contentDigest: string } | null = null;
      if (operation === 'recover') {
        vi.mocked(f.runtimeEffects.prepareImage).mockRejectedValueOnce(new Error('lost response'));
        await expect(
          service.prepare({ actor }, prepareRequest(f.thread.id, f.configuration))
        ).rejects.toMatchObject({ code: 'effect_failed' });
        const retained = f.store.listArtifacts(f.workspace.id);
        expect(retained).toHaveLength(1);
        const authored = retained[0]!;
        expect(authored.origin.kind).toBe('turn-output');
        if (authored.origin.kind !== 'turn-output')
          throw new Error('Expected authored Turn output.');
        expect(f.store.getTurn(f.workspace.id, f.thread.id, authored.origin.turnId).status).toBe(
          'failed'
        );
        seed = {
          artifactId: authored.id,
          artifactVersion: 1,
          contentDigest: authored.contentDigest,
        };
      }
      const turn = await f.store.createTurn(
        f.workspace.id,
        f.thread.id,
        'Run the selected environment operation.',
        { kind: 'user', id: actor.userId },
        null,
        { agentId: executionAgentId }
      );
      const request = seed
        ? {
            administrationThreadId: f.thread.id,
            mode: 'recover' as const,
            recoverFrom: seed,
            requestId: randomUUID(),
          }
        : prepareRequest(f.thread.id, f.configuration);
      vi.mocked(f.runtimeEffects.prepareImage).mockClear();
      vi.mocked(f.runtimeEffects.recoverImageEffect).mockClear();
      const artifacts = f.store.listArtifacts(f.workspace.id);
      const outcome = await service.prepare({ actor, administrationTurnId: turn.id }, request).then(
        (value) => ({ kind: 'prepared' as const, value }),
        (error: unknown) => ({ kind: 'refused' as const, error })
      );
      if (executionAgentId === 'assistant') {
        expect(outcome.kind).toBe('prepared');
        expect(f.runtimeEffects.prepareImage).toHaveBeenCalledOnce();
        if (operation === 'recover')
          expect(f.runtimeEffects.recoverImageEffect).toHaveBeenCalledOnce();
      } else {
        expect
          .soft(outcome.kind, 'Investigation must refuse before environment effects.')
          .toBe('refused');
        expect.soft(f.runtimeEffects.prepareImage).not.toHaveBeenCalled();
        expect.soft(f.runtimeEffects.recoverImageEffect).not.toHaveBeenCalled();
        expect.soft(f.store.listArtifacts(f.workspace.id)).toEqual(artifacts);
      }
    }
  );

  it('keeps explicit human environment preparation available', async () => {
    const f = await createFixture();
    await expect(
      f.createService().prepare({ actor }, prepareRequest(f.thread.id, f.configuration))
    ).resolves.toMatchObject({
      authoredCandidate: expect.anything(),
      resolvedCandidate: expect.anything(),
    });
    expect(f.runtimeEffects.prepareImage).toHaveBeenCalledOnce();
  });
});

// Append to existing worker-environment-preparation.test.ts; reuse its real Store fixture.
// Distinct responsibility: a returned denial cannot prove linked native Audit attribution.
describe('E7 environment refusal native evidence', () => {
  it.each(['prepare', 'recover'] as const)(
    'audits %s with the actual agent and on-behalf-of lineage',
    async (operation) => {
      const { closeTestCoreDb, createTestCoreDb } = await import('../test-support/store.js');
      const { listServerPermissionDecisions } = await import('../policy/permission-decisions.js');
      const { listServerAuditEvents } = await import('../audit-events.js');
      const f = await createFixture();
      // createTestStore already initializes this same Core database. This opens an observer,
      // not a new record owner, and supplies no fake recorder or prewritten evidence.
      const coreDb = createTestCoreDb(f.dataRoot);
      try {
        const service = f.createService();
        let recoverFrom: { artifactId: string; artifactVersion: 1; contentDigest: string } | null =
          null;
        if (operation === 'recover') {
          vi.mocked(f.runtimeEffects.prepareImage).mockRejectedValueOnce(
            new Error('lost response')
          );
          await expect(
            service.prepare({ actor }, prepareRequest(f.thread.id, f.configuration))
          ).rejects.toMatchObject({ code: 'effect_failed' });
          const authored = f.store.listArtifacts(f.workspace.id);
          expect(authored).toHaveLength(1);
          expect(authored[0]!.origin.kind).toBe('turn-output');
          if (authored[0]!.origin.kind !== 'turn-output')
            throw new Error('Expected authored Turn output.');
          expect(
            f.store.getTurn(f.workspace.id, f.thread.id, authored[0]!.origin.turnId).status
          ).toBe('failed');
          recoverFrom = {
            artifactId: authored[0]!.id,
            artifactVersion: 1,
            contentDigest: authored[0]!.contentDigest,
          };
        }
        const turn = await f.store.createTurn(
          f.workspace.id,
          f.thread.id,
          'Investigate without changing the environment.',
          { kind: 'user', id: actor.userId },
          null,
          { agentId: 'security-investigation' }
        );
        const request = recoverFrom
          ? {
              administrationThreadId: f.thread.id,
              mode: 'recover' as const,
              recoverFrom,
              requestId: randomUUID(),
            }
          : prepareRequest(f.thread.id, f.configuration);
        const beforeIds = new Set(
          listServerPermissionDecisions(coreDb).map((row) => row.decisionId)
        );
        await expect(
          service.prepare({ actor, administrationTurnId: turn.id }, request)
        ).rejects.toMatchObject({ code: 'not_granted', status: 403 });
        const decisions = listServerPermissionDecisions(coreDb).filter(
          (row) => !beforeIds.has(row.decisionId)
        );
        const denial = decisions.find((row) => row.action === `worker-environment.${operation}`);
        expect(
          denial,
          'A truthful denial must have native PermissionDecision evidence.'
        ).toMatchObject({
          ownerScope: 'server',
          result: 'deny',
          reasonCode: 'not_granted',
          subjectSummary: {
            principal: { kind: 'agent', id: 'security-investigation' },
            onBehalfOf: actor.userId,
            actor: { kind: 'agent', id: 'security-investigation', responsibleUserId: actor.userId },
            process: { workspaceId: f.workspace.id, threadId: f.thread.id, turnId: turn.id },
          },
          contextSummary: { threadId: f.thread.id, turnId: turn.id, requestId: request.requestId },
        });
        if (!denial) throw new Error('The required denial evidence is absent.');
        const audit = listServerAuditEvents(coreDb).find(
          (event) => event.permissionDecisionId === denial.decisionId
        );
        expect(
          audit,
          'The denial must link to real native Audit, not a supplied callback.'
        ).toMatchObject({
          permissionDecisionId: denial.decisionId,
          actor: { kind: 'agent', id: 'security-investigation', responsibleUserId: actor.userId },
          threadId: f.thread.id,
          turnId: turn.id,
          requestId: request.requestId,
        });
        expect(denial.auditEventId).toBe(audit!.id);
      } finally {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
      }
    }
  );
});

const operationalImageCases = [
  'healthy',
  'callbackException',
  'journalRecovery',
  'journalRetry',
  'journalCleanControl',
] as const;

const imageBoundaryCases = [
  'retirementRetry',
  'retirementClean',
  'retirementProducer',
  'retirementRecovery',
  'buildExposureRetry',
  'queuedSnapshot',
  'queuedSnapshotControl',
  'queuedCustomRecord',
  'queuedCallbackReceivers',
  'queuedAndDirectRecordRefusal',
  'retirementPollRetry',
  'retirementClose',
  'retirementEarlyTimer',
] as const;

const dataRecordCases = [
  'recordNullControl',
  'recordPlainControl',
  'recordForeignControl',
  'recordNodeControl',
  'recordDictionary',
  'recordBorrowedConstructor',
  'recordClass',
  'recordNested',
] as const;

for (const [title, cases] of [
  ['r2d preparation reader outage across image poll', ['healthy', 'administrator', 'privateHome']],
  ['review r2e operational image', operationalImageCases],
  ['review r2i image boundary', imageBoundaryCases],
  ['review r2k data records', dataRecordCases],
] as const) {
  it.each(cases)(`${title}: %s`, async (failure) => {
    const original = await createFixture();
    const { coreDb, dataRoot } = original;
    const storage = await openAdmittedTestNanoHost(coreDb);
    const authority = createNanoHostTransportSessionAuthority();
    const target = {
      coreDb,
      deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
      identityId: 'fixture',
      targetId: 'fixture',
      nativeStorage: storage.value,
    };
    const shutdown = new AbortController();
    const effectHandler = vi.fn(async () => ({ digest: imageDigest }));
    const dispatch = createNanoHostSessionDispatch({
      coreDb,
      sessionAuthority: authority,
      settlePreparedImage: (result) => settlePreparedNanoHostImage(coreDb, storage, result),
      shutdownSignal: shutdown.signal,
      effectHandler,
    });
    onTestFinished(() => dispatch.close?.());
    const allocated = await transitionAdmittedNanoHostRuntimeTarget(storage.value, {
      kind: 'allocate',
      targetId: target.targetId,
      identityId: target.identityId,
      deploymentId: target.deploymentId,
      observedAt: new Date().toISOString(),
    });
    if (allocated.state !== 'ready' || !allocated.value)
      throw new Error('Fixture RuntimeTarget allocation unavailable.');
    const app = new Hono<{ Variables: AuthVariables }>();
    let buildExposureUnavailable = false;
    registerNanoHostSessionEffectRoutes({
      app,
      dispatch,
      exposureAvailable(entry) {
        if (buildExposureUnavailable && entry.endsWith('/image.build/input')) {
          buildExposureUnavailable = false;
          throw new Error('Temporary exposure read failure.');
        }
        return true;
      },
    });
    const listening = getRequestListener(app.fetch);
    const admitted = Promise.withResolvers<object>();
    const server = createServer((request, response) => {
      if (request.url === '/') {
        admitted.resolve(readNanoHostPhysicalConnectionContext(request)!);
        response.end();
      } else {
        void listening(request, response);
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture failed to listen.');
    const client = connect(`http://127.0.0.1:${address.port}`);
    onTestFinished(async () => {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const probe = client.request({ ':path': '/' });
    probe.resume();
    probe.end();
    const physical = await admitted.promise;
    authority.admit({
      physicalConnection: physical,
      identityId: target.identityId,
      connectionGeneration: allocated.value.connectionGeneration,
    });
    await dispatch.readiness!(
      physical,
      Buffer.from(
        JSON.stringify({
          physicalEpoch: testEntityId('hepoch', 'r2d-image'),
          providerGatewayRef: `sha256:${'a'.repeat(64)}`,
          providerWorkspace: 'default',
          providerMappingVersion: 1,
          createPrincipalRef: `sha256:${'b'.repeat(64)}`,
        })
      ),
      target
    );

    const post = async (path: string, headers?: Record<string, string>) => {
      const stream = client.request({
        ':method': 'POST',
        ':path': `/api/nanohost/transport/effects/${path}`,
        ...headers,
      });
      const response = once(stream, 'response');
      stream.end('{}');
      const [received] = await response;
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      return { status: received[':status'], body: Buffer.concat(chunks) };
    };
    const poll = async () => {
      const { status, body } = await post('image.acquire');
      return {
        status,
        requestId: status === 200 ? JSON.parse(body.toString()).requestId : undefined,
      };
    };
    const requestId = 'c'.repeat(64);
    if (failure === 'buildExposureRetry') {
      const dockerfile = 'FROM scratch\n';
      void dispatch
        .effect({
          kind: 'image.build',
          requestId,
          input: {
            dockerfile,
            dockerfileDigest: sha256(dockerfile),
            contextDigest: EMPTY_BUILD_CONTEXT_DIGEST,
          },
          beforeDelivery: () => () => {},
        })
        .catch(() => undefined);
      expect((await post('image.build')).status).toBe(200);
      const headers = { 'content-type': 'application/json', 'x-openkit-request-id': requestId };
      buildExposureUnavailable = true;
      const unavailable = await post('image.build/input', headers);
      const recovered = await post('image.build/input', headers);
      const duplicate = await post('image.build/input', headers);
      expect(unavailable.status).toBe(503);
      expect(unavailable.body.includes(dockerfile)).toBe(false);
      expect(recovered).toEqual({ status: 200, body: Buffer.from(dockerfile) });
      expect(duplicate.status).toBe(409);
      expect(duplicate.body.includes(dockerfile)).toBe(false);
      await dispatch.result(physical, 'image.build', { requestId, digest: imageDigest });
      return;
    }

    if (
      failure.startsWith('queued') ||
      failure.startsWith('retirement') ||
      failure.startsWith('record')
    ) {
      const publish = journalOwner.publishCoreJournal;
      let originalImageStep: ReturnType<typeof decodeExecutionJournalInvocation>['ref'] | undefined;
      // Use the real Native ACK to select the original journal step, then reread its durable control.
      const publishAndCaptureImageStep: typeof publish = async (...args) => {
        const acknowledged = await publish(...args);
        if (args[1].kind === 'image-intent' && acknowledged !== null) {
          originalImageStep = decodeExecutionJournalInvocation(acknowledged).ref;
        }
        return acknowledged;
      };
      const readOriginalImageControl = () => {
        if (!originalImageStep) throw new Error('Missing original image intent acknowledgement.');
        const step = readExecutionJournalInvocation(coreDb, originalImageStep);
        expect(step.control.workId).toBe('r2i-work');
        return step.control;
      };
      const actor = { kind: 'user' as const, id: testEntityId('usr', 'r2i-original') };
      let refuse = false;
      const effect = {
        kind: 'image.acquire' as const,
        requestId,
        input: { imageReference: 'example:original' },
        imageSettlement: {
          authoredArtifactId: testEntityId('ar', 'r2i-image'),
          authoredArtifactVersion: 1 as const,
          authoredContentDigest: sha256('candidate'),
          inputDigest: sha256('image'),
        },
        imageExecution: {
          actor,
          workId: 'r2i-work',
          authorize: () =>
            refuse
              ? { kind: 'invalid' as const, error: new Error('Original image authority ended.') }
              : { kind: 'valid' as const, value: undefined },
        },
      };
      if (failure.startsWith('record')) {
        const constructorRead = vi.fn(() => Object);
        const dictionary = Object.create(null);
        if (failure === 'recordBorrowedConstructor') dictionary.constructor = Object;
        else Object.defineProperty(dictionary, 'constructor', { get: constructorRead });
        class Candidate {
          constructor(data: typeof effect.imageSettlement) {
            Object.assign(this, data);
          }
        }
        const prepared = effect.imageSettlement;
        const candidate =
          failure === 'recordNullControl'
            ? Object.assign(Object.create(null), prepared)
            : failure === 'recordPlainControl'
              ? { ...prepared }
              : failure === 'recordForeignControl'
                ? runInNewContext('JSON.parse(value)', { value: JSON.stringify(prepared) })
                : failure === 'recordNodeControl'
                  ? deserialize(serialize(prepared))
                  : failure === 'recordClass'
                    ? new Candidate(prepared)
                    : Object.assign(Object.create(dictionary), prepared);
        const testEffect =
          failure === 'recordNested'
            ? { ...effect, input: { imageReference: candidate } }
            : { ...effect, imageSettlement: candidate };
        const coldId = 'e'.repeat(64);
        const recover = () =>
          dispatch.expectResultOnly!([
            {
              kind: 'image.build',
              requestId: coldId,
              imageSettlement:
                failure === 'recordNested' ? { ...prepared, inputDigest: candidate } : candidate,
            },
          ]);
        if (failure.endsWith('Control') && failure !== 'recordForeignControl') {
          await expect(dispatch.effect(physical, testEffect)).resolves.toEqual({
            digest: imageDigest,
          });
          expect(effectHandler).toHaveBeenCalledTimes(1);
          const queued = dispatch.effect(testEffect);
          void queued.catch(() => undefined);
          await vi.waitFor(async () => expect(await poll()).toEqual({ status: 200, requestId }));
          await dispatch.result(physical, 'image.acquire', { requestId, digest: imageDigest });
          await expect(queued).resolves.toMatchObject({ digest: imageDigest });
          const retained = recover();
          await dispatch.result(physical, 'image.build', {
            requestId: coldId,
            digest: imageDigest,
          });
          await expect(retained).resolves.toMatchObject({ result: { digest: imageDigest } });
        } else {
          const submit = (call: () => Promise<unknown>) =>
            Promise.race([
              Promise.resolve()
                .then(call)
                .then(
                  () => 'accepted',
                  (error) => error.status
                ),
              new Promise<string>((resolve) => setImmediate(() => resolve('pending'))),
            ]);
          const actual = await Promise.all([
            submit(() => dispatch.effect(physical, testEffect)),
            submit(() => dispatch.effect(testEffect)),
            submit(recover),
          ]);
          expect(actual).toEqual([400, 400, 400]);
          expect(effectHandler).toHaveBeenCalledTimes(0);
          expect(await post('image.acquire')).toEqual({ status: 204, body: Buffer.alloc(0) });
          provePreparationRowAbsent(coreDb, 'r2i-work');
        }
        expect(constructorRead).toHaveBeenCalledTimes(0);
        return;
      }
      if (failure === 'queuedAndDirectRecordRefusal') {
        const candidate = Object.setPrototypeOf(effect.imageSettlement, { inherited: true });
        const status = async (submit: () => Promise<unknown>) =>
          Promise.race([
            Promise.resolve()
              .then(submit)
              .then(
                () => 200,
                (error) => error.status
              ),
            new Promise<string>((resolve) => setImmediate(() => resolve('pending'))),
          ]);
        const readiness = await Promise.all([
          status(() => dispatch.effect(physical, effect)),
          status(() => dispatch.effect(effect)),
          status(() =>
            dispatch.expectResultOnly!([
              { kind: 'image.acquire', requestId, imageSettlement: candidate },
            ])
          ),
        ]);
        expect(readiness).toEqual([400, 400, 400]);
        expect(await post('image.acquire')).toEqual({ status: 204, body: Buffer.alloc(0) });
        return;
      }
      if (failure === 'queuedCallbackReceivers') {
        const provenance = {
          ...effect.imageExecution,
          checks: 0,
          authorize() {
            expect(this).toBe(provenance);
            this.checks++;
            return { kind: 'valid' as const, value: undefined };
          },
        };
        const request = {
          ...effect,
          imageExecution: provenance,
          preparations: 0,
          results: [] as unknown[],
          beforeDelivery() {
            expect(this).toBe(request);
            this.preparations++;
            return () => {};
          },
          async consumeResult(result: Readonly<Record<string, unknown>>) {
            expect(this).toBe(request);
            this.results.push(result);
          },
        };
        const result = dispatch.effect(request);
        void result.catch(() => undefined);
        await vi.waitFor(async () => expect(await poll()).toEqual({ status: 200, requestId }));
        await dispatch.result(physical, 'image.acquire', { requestId, digest: imageDigest });
        await expect(result).resolves.toMatchObject({ digest: imageDigest });
        expect(provenance.checks).toBe(3);
        expect(request.preparations).toBe(1);
        expect(request.results).toEqual([{ digest: imageDigest }]);
        return;
      }
      if (failure === 'queuedCustomRecord') {
        Object.setPrototypeOf(effect.input, { inherited: true });
        const disposition = await Promise.race([
          dispatch.effect(effect).catch((error: unknown) => error),
          new Promise((resolve) => setImmediate(() => resolve('pending'))),
        ]);
        expect(disposition).toMatchObject({ status: 400 });
        return;
      }
      if (failure === 'queuedSnapshot' || failure === 'queuedSnapshotControl') {
        const journal = vi
          .spyOn(journalOwner, 'publishCoreJournal')
          .mockImplementation(publishAndCaptureImageStep);
        onTestFinished(() => journal.mockRestore());
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const acknowledgement = vi.spyOn(storage.value.owner, 'afterWorkerControlAcknowledgement');
        acknowledgement.mockImplementationOnce(async (read) => {
          entered.resolve();
          await release.promise;
          return read();
        });
        const settled = dispatch.effect(effect);
        void settled.catch(() => undefined);
        await entered.promise;
        const originalActor = { ...actor };
        const originalCandidate = { ...effect.imageSettlement };
        if (failure === 'queuedSnapshot') {
          effect.input.imageReference = 'example:replacement';
          Reflect.set(effect.imageSettlement, 'authoredArtifactVersion', 2);
          actor.id = testEntityId('usr', 'r2i-replacement');
        }
        release.resolve();
        acknowledgement.mockRestore();
        const queued = await vi.waitFor(async () => {
          const response = await post('image.acquire');
          expect(response.status).toBe(200);
          return JSON.parse(response.body.toString());
        });
        expect(queued).toMatchObject({ requestId, imageReference: 'example:original' });
        expect(readOriginalImageControl().actor).toEqual(originalActor);
        await dispatch.result(physical, 'image.acquire', { requestId, digest: imageDigest });
        await expect(settled).resolves.toMatchObject({ digest: imageDigest });
        const retained = await dispatch.expectResultOnly!([
          { kind: 'image.acquire', requestId, imageSettlement: originalCandidate },
        ]);
        expect(retained.result).toMatchObject({ digest: imageDigest });
        return;
      }

      const firstFailure = Promise.withResolvers<void>();
      let abandonWrites = 0;
      const writer = vi
        .spyOn(journalOwner, 'publishCoreJournal')
        .mockImplementation(async (...args) => {
          if (
            args[1].kind === 'image-abandon' &&
            ++abandonWrites === 1 &&
            failure !== 'retirementClean' &&
            failure !== 'retirementEarlyTimer'
          ) {
            firstFailure.resolve();
            throw new Error('Temporary journal failure.');
          }
          return publishAndCaptureImageStep(...args);
        });
      onTestFinished(() => writer.mockRestore());
      const scheduled = Promise.withResolvers<() => void>();
      const rescheduled = Promise.withResolvers<{ delay: number; fire: () => void }>();
      let captureReschedule = false;
      const schedule = globalThis.setTimeout;
      const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        callback,
        delay,
        ...args
      ) => {
        const timer = schedule(callback, delay, ...args);
        const fire = () => {
          clearTimeout(timer);
          callback(...args);
        };
        if (captureReschedule && delay !== undefined) {
          rescheduled.resolve({ delay, fire });
        } else if (delay && delay > 850_000 && delay <= 900_000) {
          scheduled.resolve(fire);
        }
        return timer;
      }) as typeof setTimeout);
      onTestFinished(() => timers.mockRestore());
      let originalRejected = false;
      const pollRetirement = failure === 'retirementPollRetry' || failure === 'retirementClose';
      const originalWaiter = dispatch.effect(effect).catch(() => {
        originalRejected = true;
      });
      const deadline = await scheduled.promise;
      if (pollRetirement) {
        timers.mockRestore();
        refuse = true;
        expect((await poll()).status).toBe(503);
        expect(abandonWrites).toBe(1);
        if (failure === 'retirementClose') {
          shutdown.abort();
          await originalWaiter;
          await new Promise<void>((resolve) => schedule(resolve, 250));
          expect(abandonWrites).toBe(1);
          expect((await post('image.acquire')).status).toBe(503);
          return;
        }
      } else if (failure === 'retirementEarlyTimer') {
        const originalDeadline = readOriginalImageControl().deadlineUnixNano;
        if (originalDeadline === null) throw new Error('Missing original image intent deadline.');
        const expiry = Number(originalDeadline / 1_000_000n);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(expiry - 1);
        try {
          captureReschedule = true;
          deadline();
          const retry = await Promise.race([
            rescheduled.promise,
            new Promise<null>((resolve) => setImmediate(() => resolve(null))),
          ]);
          expect(retry?.delay).toBe(1);
          expect(abandonWrites).toBe(0);
          timers.mockRestore();
          clock.mockReturnValue(expiry);
          retry!.fire();
        } finally {
          clock.mockRestore();
        }
      } else {
        timers.mockRestore();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 900_001);
        try {
          deadline();
        } finally {
          clock.mockRestore();
        }
      }
      const nextRequest = 'd'.repeat(64);
      const nextEffect = () =>
        dispatch.effect({
          kind: 'image.acquire',
          requestId: nextRequest,
          input: { imageReference: 'example:next' },
          beforeDelivery: () => () => {},
        });
      if (failure === 'retirementProducer' || failure === 'retirementRecovery') {
        await firstFailure.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (failure === 'retirementRecovery') {
          const next = dispatch.expectResultOnly!([
            { kind: 'image.acquire', requestId: nextRequest },
          ]);
          void next.catch(() => undefined);
          await vi.waitFor(() => expect(originalRejected).toBe(true));
          await dispatch.result(physical, 'image.acquire', {
            requestId: nextRequest,
            digest: imageDigest,
          });
          await expect(next).resolves.toMatchObject({ result: { digest: imageDigest } });
          return;
        }
        const next = nextEffect();
        void next.catch(() => undefined);
        await vi.waitFor(() => expect(originalRejected).toBe(true));
      } else {
        await vi.waitFor(() => expect(originalRejected).toBe(true), { timeout: 1_500 });
        await originalWaiter;
        expect(abandonWrites).toBe(
          failure === 'retirementClean' || failure === 'retirementEarlyTimer' ? 1 : 2
        );
        void nextEffect().catch(() => undefined);
      }
      expect(await poll()).toEqual({ status: 200, requestId: nextRequest });
      await dispatch.result(physical, 'image.acquire', {
        requestId: nextRequest,
        digest: imageDigest,
      });
      return;
    }

    const effects = createWorkerEnvironmentRuntimeEffects(dispatch, TEST_WORKER_RELEASE_IDENTITY);
    const afterJournal = Promise.withResolvers<void>();
    let arm = false;
    let outages = 0;
    if (failure === 'administrator' || failure === 'privateHome') {
      Object.defineProperty(original.state, failure, {
        get() {
          if (arm) {
            arm = false;
            outages += 1;
            throw new Error('temporary reader failure');
          }
          return true;
        },
      });
    }
    const retire =
      failure === 'journalRecovery' ||
      failure === 'journalRetry' ||
      failure === 'journalCleanControl';
    const publish = journalOwner.publishCoreJournal;
    type Abandon = Extract<Parameters<typeof publish>[1], { kind: 'image-abandon' }>;
    let refusedCleanup: Abandon | undefined;
    let journalWrites = 0;
    if (retire) {
      const writer = vi
        .spyOn(journalOwner, 'publishCoreJournal')
        .mockImplementation(async (...args) => {
          const input = args[1];
          if (input.kind === 'image-abandon') {
            journalWrites += 1;
            if (failure !== 'journalCleanControl' && !refusedCleanup) {
              refusedCleanup = input;
              throw Object.assign(new Error('journal unavailable'), { status: 503 });
            }
          }
          return publish(...args);
        });
      onTestFinished(() => writer.mockRestore());
    }
    vi.mocked(original.runtimeEffects.prepareImage).mockImplementationOnce((request) => {
      let reads = 0;
      return effects.prepareImage({
        ...request,
        authorize: () => {
          if (arm && (failure === 'callbackException' || retire)) {
            arm = false;
            outages += 1;
            if (failure === 'callbackException') throw new Error('temporary reader failure');
            original.state.privateHome = false;
          }
          const result = request.authorize();
          if (++reads === 3) afterJournal.resolve();
          return result;
        },
      });
    });
    let waiter = 'pending';
    const result = original
      .createService()
      .prepare({ actor }, prepareRequest(original.thread.id, original.configuration))
      .then(
        () => {
          waiter = 'settled';
        },
        () => {
          waiter = 'rejected';
        }
      );
    await Promise.race([
      afterJournal.promise,
      result.then(() => {
        throw new Error('Preparation ended before first carriage.');
      }),
    ]);
    arm = failure !== 'healthy';
    const first = await poll();
    if (retire) {
      if (failure === 'journalRecovery') {
        expect(refusedCleanup?.accepted).toBe(false);
        await publish(coreDb, refusedCleanup!);
        expect(readExecutionJournalInvocation(coreDb, refusedCleanup!.ref).state).not.toBe(
          'intent'
        );
      }
      const recovered = await poll();
      const nextRequest = 'c'.repeat(64);
      const nextWaiter = dispatch.effect({
        kind: 'image.acquire',
        input: { imageReference: 'example:latest' },
        requestId: nextRequest,
        beforeDelivery: () => () => {},
      });
      const nextState = nextWaiter.then(
        () => 'settled',
        () => 'rejected'
      );
      const next = await poll();
      const nextDisposition = await Promise.race([
        nextState,
        new Promise((resolve) => setImmediate(() => resolve('pending'))),
      ]);
      await Promise.race([result, new Promise((resolve) => setTimeout(resolve, 250))]);
      expect([
        first.status,
        recovered.status,
        next.status,
        next.requestId,
        nextDisposition,
        waiter,
        journalWrites,
      ]).toEqual([
        failure === 'journalCleanControl' ? 204 : 503,
        204,
        200,
        nextRequest,
        'pending',
        'rejected',
        failure === 'journalRetry' ? 2 : 1,
      ]);
      return;
    }
    const second = await poll();
    await new Promise((resolve) => setImmediate(resolve));
    expect([
      first.status,
      Boolean(first.requestId),
      second.status,
      Boolean(second.requestId),
      waiter,
      outages,
    ]).toEqual(
      failure === 'healthy'
        ? [200, true, 204, false, 'pending', 0]
        : [503, false, 200, true, 'pending', 1]
    );
  });
}
