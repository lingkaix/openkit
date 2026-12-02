import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ActivateWorkerEnvironmentRequest,
  type WorkerEnvironmentAffectedStorage,
  type WorkerEnvironmentAuthoredCandidateArtifact,
  type WorkerEnvironmentReplaceNow,
  type WorkerEnvironmentResolvedCandidateArtifact,
  workerEnvironmentActivationConfirmation,
} from '@openkit/app-api-schemas';
import { NativeEnvironmentRecordSchema } from '@openkit/worker-protocol';
import { parse } from 'jsonc-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../auth/identity.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import type { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import type { FsStore } from '../lib/store.js';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import { closeSchedulerExecutionAttemptWithoutEffects } from '../runtime/execution-attempts.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import {
  createNanoHostHarnessRuntime,
  openNanoHostAgentSessionBinding,
} from '../runtime/nanohost-harness.js';
import { readAdmittedWorkerImageEnvironment } from '../runtime/worker-image-settlements.js';
import { getWorkerStoragePlacement } from '../runtime/worker-storage-binding-records.js';
import {
  activateWorkerStorageAttachment,
  createAndReserveWorkerStorageAttachment,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-bindings.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { TEST_NANOHOST_PROVIDER_READINESS } from '../test-support/nanohost-provider-readiness.js';
import {
  recordTestNativeRuntimeTarget,
  seedTestNativeImageSettlement,
} from '../test-support/native-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  type CreateWorkerEnvironmentActivationInput,
  createWorkerEnvironmentActivation,
  createWorkerEnvironmentAffectedStorageDeriver,
} from './worker-environment-activation.js';
import type { ReadWorkerEnvironmentResolvedCandidate } from './worker-environment-preparation.js';
import { materializeRuntimeImage } from './worker-environment-preparation.js';

const NOW = '2026-09-11T00:00:00.000Z';
const CONFIG_REVISION = `sha256:${'a'.repeat(64)}`;
const WRITTEN_REVISION = `sha256:${'b'.repeat(64)}`;
const CANDIDATE_DIGEST = `sha256:${'c'.repeat(64)}`;
const DEFAULTS_DIGEST = 'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';
const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;
const TARGET = { agentId: 'agent_worker_fixture', kind: 'agent' as const };
const CONFIGURATION = {
  expectedRevision: CONFIG_REVISION,
  fileId: 'agents/agent_worker_fixture.agent.jsonc',
};
const DECLARATION = {
  kind: 'reference' as const,
  pullPolicy: 'if-not-present' as const,
  ref: 'ghcr.io/openkit/worker-fixture:mutable',
};
const DOCKERFILE = 'FROM scratch\n';
const BUILD_DECLARATION = {
  arguments: {},
  contextDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  contextRef: 'build-context://empty/v1' as const,
  egress: [{ host: 'registry.npmjs.org', port: 443 }],
  input: {
    content: DOCKERFILE,
    digest: `sha256:${createHash('sha256').update(DOCKERFILE).digest('hex')}`,
    kind: 'dockerfile' as const,
  },
  kind: 'build' as const,
  layerLimit: 128,
  outputLimitBytes: 21_474_836_480,
  timeLimitSeconds: 1800,
};
const PINNED_IMAGE = {
  kind: 'reference',
  pullPolicy: 'never',
  ref: IMAGE_DIGEST,
};
const LAYOUT: WorkerStorageLayout = {
  family: 'openkit-worker',
  gid: 1000,
  platform: { architecture: 'amd64', os: 'linux' },
  targets: [{ target: '/workspace' }, { target: '/sandbox' }],
  uid: 1000,
  version: '1',
  workingDirectory: '/tmp/openkit-bootstrap',
};
const ACTOR: Actor = { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' };

const openDbs: CoreDb[] = [];

afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  vi.restoreAllMocks();
  for (const coreDb of openDbs.splice(0)) coreDb.sqlite.close();
});

interface BaseFixture {
  readonly administrationThreadId: string;
  readonly administrationWorkspaceId: string;
  readonly coreDb: CoreDb;
  readonly store: FsStore;
}

/**
 * The App's admitted NanoHost joins of activation (`app.ts`): the exact read and the confirmed-defaults
 * admission go through the latest admitted owner of the fixture root, as production passes its owner.
 */
function admittedActivationStorage(coreDb: CoreDb) {
  const owner = () => {
    const current = currentAdmittedTestNanoHostOwner(coreDb);
    if (!current) throw new Error('The activation fixture has no admitted NanoHost owner.');
    return current;
  };
  return {
    readNanoHost: (query) => owner().read(query),
    admitImageEnvironment: (candidate, measurement) =>
      owner().workerImage({
        kind: 'environment',
        candidate,
        environment: NativeEnvironmentRecordSchema.parse(measurement),
      }),
  } satisfies Pick<
    CreateWorkerEnvironmentActivationInput,
    'readNanoHost' | 'admitImageEnvironment'
  >;
}

/** Creates Core storage plus one private administration Thread. */
async function createBaseFixture(): Promise<BaseFixture> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-environment-activation-'));
  const coreDb = openCoreDb(dataRoot);
  openDbs.push(coreDb);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  const privateWorkspace = await store.ensureQuickChatWorkspace(ACTOR.userId);
  const administrationThread = await store.createThread(
    privateWorkspace.id,
    'Administration',
    testEntityId('th', 'thread_administration'),
    'administration',
    { visibility: 'private', privateOwnerUserId: ACTOR.userId }
  );
  return {
    administrationThreadId: administrationThread.id,
    administrationWorkspaceId: privateWorkspace.id,
    coreDb,
    store,
  };
}

/** Returns one valid Agent configuration source with a different current image. */
function agentConfigurationSource(): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      requiredFeatures: [],
      id: TARGET.agentId,
      displayName: 'Worker Fixture',
      models: {
        preferredLogicalModelId: 'reasoning',
        allowedLogicalModelIds: ['reasoning'],
      },
      runtime: {
        kind: 'future-runtime',
        adapter: 'future-adapter',
        image: {
          kind: 'reference',
          ref: 'ghcr.io/openkit/worker-fixture:old',
          pullPolicy: 'if-not-present',
        },
        binaries: [
          { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
          { id: 'future-runtime', path: '/usr/local/bin/future-runtime' },
        ],
      },
      sandbox: { network: [] },
    },
    null,
    2
  );
}

/** Creates an exact immutable A/B pair for one activation request. */
async function candidatePair(
  fixture: BaseFixture,
  affectedStorage: readonly WorkerEnvironmentAffectedStorage[],
  replaceNow: WorkerEnvironmentReplaceNow | null,
  declaration: WorkerEnvironmentAuthoredCandidateArtifact['declaration'] = DECLARATION
): ReadWorkerEnvironmentResolvedCandidate {
  const authoredCandidate = {
    artifactId: testEntityId('ar', 'artifact_authored_environment'),
    artifactVersion: 1 as const,
    contentDigest: CANDIDATE_DIGEST,
  };
  const resolvedCandidate = {
    artifactId: testEntityId('ar', 'artifact_resolved_environment'),
    artifactVersion: 1 as const,
    contentDigest: `sha256:${'e'.repeat(64)}`,
  };
  const authored: WorkerEnvironmentAuthoredCandidateArtifact = {
    affectedStorage: [...affectedStorage],
    configuration: CONFIGURATION,
    declaration,
    kind: 'worker-environment-authored-candidate',
    replaceNow,
    schemaVersion: 1,
    target: TARGET,
  };
  const resolved: WorkerEnvironmentResolvedCandidateArtifact = {
    affectedStorage: [...affectedStorage],
    authoredCandidate,
    configuration: CONFIGURATION,
    image: {
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      digest: IMAGE_DIGEST,
      environmentDefaults: {
        defaultsDigest: DEFAULTS_DIGEST,
        names: [],
        classification: 'unadmitted',
      },
      platform: LAYOUT.platform,
      storageLayout: {
        family: LAYOUT.family,
        gid: LAYOUT.gid,
        targets: LAYOUT.targets,
        uid: LAYOUT.uid,
        version: LAYOUT.version,
        workingDirectory: LAYOUT.workingDirectory,
      },
    },
    kind: 'worker-environment-resolved-candidate',
    replaceNow,
    schemaVersion: 1,
    target: TARGET,
  };
  await seedTestNativeImageSettlement(fixture.coreDb, {
    authoredArtifactId: authoredCandidate.artifactId,
    authoredArtifactVersion: 1,
    authoredContentDigest: authoredCandidate.contentDigest,
    inputDigest: commandInputHash(materializeRuntimeImage(declaration)),
    requestId: '1'.repeat(64),
    operation: declaration.kind === 'build' ? 'image.build' : 'image.acquire',
    outcome: { kind: 'success', imageDigest: IMAGE_DIGEST },
  });
  return {
    authored,
    authoredCandidate,
    resolved,
    resolvedCandidate,
    threadId: fixture.administrationThreadId,
    workspaceId: fixture.administrationWorkspaceId,
  };
}

/** Creates one canonical activation request for a candidate pair. */
function activationRequest(
  pair: ReadWorkerEnvironmentResolvedCandidate,
  requestId = '11111111-1111-4111-8111-111111111111'
): ActivateWorkerEnvironmentRequest {
  const facts = {
    affectedStorage: pair.resolved.affectedStorage,
    configuration: pair.resolved.configuration,
    replaceNow: pair.resolved.replaceNow,
    resolvedCandidate: pair.resolvedCandidate,
    target: pair.resolved.target,
  };
  return {
    ...facts,
    confirmation: workerEnvironmentActivationConfirmation({ ...facts, image: pair.resolved.image }),
    requestId,
  };
}

/** Creates a deterministic in-memory configuration service with exact CAS observation. */
function configurationService(alreadyPinned = false) {
  const manifest = parse(agentConfigurationSource());
  if (alreadyPinned) manifest.runtime.image = PINNED_IMAGE;
  let content = JSON.stringify(manifest, null, 2);
  let revision = CONFIG_REVISION;
  const readFile = vi.fn((_id: string) => ({
    content,
    file: {
      exists: true,
      id: CONFIGURATION.fileId,
      kind: 'agent' as const,
      path: `DATA_ROOT/config/${CONFIGURATION.fileId}`,
      revision,
      updatedAt: NOW,
    },
  }));
  const updateFile = vi.fn((input: Parameters<RuntimeConfigFileService['updateFile']>[0]) => {
    if (input.expectedRevision !== revision || !input.content) throw new Error('stale');
    content = input.content;
    revision = WRITTEN_REVISION;
    return {
      diagnostics: [],
      file: {
        exists: true,
        id: CONFIGURATION.fileId,
        kind: 'agent' as const,
        path: `DATA_ROOT/config/${CONFIGURATION.fileId}`,
        revision,
        updatedAt: NOW,
      },
    };
  });
  return {
    files: { readFile, updateFile } as Pick<RuntimeConfigFileService, 'readFile' | 'updateFile'>,
    readContent: () => content,
    readFile,
    updateFile,
  };
}

/** Returns the only reload fact consumed by the activation owner. */
function reloadResult(status: 'applied' | 'failed') {
  return { status } as ReturnType<RuntimeConfigManager['reload']>;
}

describe('Worker environment activation', () => {
  it('keeps capture out between confirmed image publication and private Turn creation', async () => {
    const fixture = await createBaseFixture();
    const pair = await candidatePair(fixture, [], null);
    const config = configurationService();
    const storage = admittedActivationStorage(fixture.coreDb);
    const freeze = () =>
      getControlStoreWorkerClient().tryFreezeWorkspace(
        fixture.coreDb.dataRoot,
        fixture.administrationWorkspaceId,
        () => []
      );
    let competingCapture: ReturnType<typeof freeze> | undefined;
    const activation = createWorkerEnvironmentActivation({
      ...storage,
      admitImageEnvironment: async (candidate, measurement) => {
        await storage.admitImageEnvironment(candidate, measurement);
        competingCapture = freeze();
      },
      runtimeEffects: {
        inspectImage: async () => ({
          imageDigest: IMAGE_DIGEST,
          layout: LAYOUT,
          layoutDigest: `sha256:${'f'.repeat(64)}`,
          environmentDefaults: { defaultsDigest: DEFAULTS_DIGEST, values: {} },
        }),
      },
      configFilesForActor: () => config.files,
      coreDb: fixture.coreDb,
      now: () => NOW,
      preparation: { readResolved: () => pair },
      reloadRuntimeConfig: () => reloadResult('applied'),
      replaceResidentWork: vi.fn(),
      requireCurrentAdministrator: vi.fn(),
      store: fixture.store,
    });

    try {
      await expect(
        activation.activate({ actor: ACTOR }, activationRequest(pair))
      ).resolves.toMatchObject({
        configuration: { fileId: CONFIGURATION.fileId, revision: WRITTEN_REVISION },
      });
      expect(competingCapture?.status).toBe('busy');
      expect(
        fixture.store.listThreadTurns(
          fixture.administrationWorkspaceId,
          fixture.administrationThreadId
        )
      ).toMatchObject([{ status: 'completed' }]);
      const afterActivation = freeze();
      try {
        expect(afterActivation.status).toBe('frozen');
      } finally {
        if (afterActivation.status === 'frozen') afterActivation.release();
      }
    } finally {
      if (competingCapture?.status === 'frozen') competingCapture.release();
    }
  });

  it.each(['before-inspection', 'during-inspection'] as const)(
    'refuses a Thread that becomes busy %s without admitting defaults or changing configuration',
    async (phase) => {
      const fixture = await createBaseFixture();
      const pair = await candidatePair(fixture, [], null);
      const config = configurationService();
      let otherTurn: ReturnType<FsStore['createTurn']> | undefined;
      const occupyThread = async () => {
        otherTurn = await fixture.store.createTurn(
          fixture.administrationWorkspaceId,
          fixture.administrationThreadId,
          'Other administration work',
          { kind: 'user', id: ACTOR.userId }
        );
      };
      if (phase === 'before-inspection') await occupyThread();
      const inspectImage = vi.fn(async () => {
        if (phase === 'during-inspection') await occupyThread();
        return {
          imageDigest: IMAGE_DIGEST,
          layout: LAYOUT,
          layoutDigest: `sha256:${'f'.repeat(64)}`,
          environmentDefaults: { defaultsDigest: DEFAULTS_DIGEST, values: {} },
        };
      });
      const reloadRuntimeConfig = vi.fn(() => reloadResult('applied'));
      const replaceResidentWork = vi.fn();
      const activation = createWorkerEnvironmentActivation({
        runtimeEffects: { inspectImage },
        configFilesForActor: () => config.files,
        coreDb: fixture.coreDb,
        ...admittedActivationStorage(fixture.coreDb),
        now: () => NOW,
        preparation: { readResolved: () => pair },
        reloadRuntimeConfig,
        replaceResidentWork,
        requireCurrentAdministrator: vi.fn(),
        store: fixture.store,
      });

      await expect(
        activation.activate({ actor: ACTOR }, activationRequest(pair))
      ).rejects.toMatchObject({
        code: 'thread_busy',
      });
      expect(inspectImage).toHaveBeenCalledTimes(phase === 'before-inspection' ? 0 : 1);
      expect(
        readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
          sqlite
            .prepare('SELECT native_environment_json AS environment FROM worker_image_settlements')
            .get()
        )
      ).toEqual({ environment: null });
      expect(config.updateFile).not.toHaveBeenCalled();
      expect(reloadRuntimeConfig).not.toHaveBeenCalled();
      expect(replaceResidentWork).not.toHaveBeenCalled();
      const turns = fixture.store.listThreadTurns(
        fixture.administrationWorkspaceId,
        fixture.administrationThreadId
      );
      expect(turns).toEqual([otherTurn]);
      expect(turns[0]?.status).toBe('running');
    }
  );

  it.each([
    ['mutable reference tag', DECLARATION],
    ['build declaration', BUILD_DECLARATION],
  ] as const)(
    'pins resolved B after a %s by exact SHA CAS and replays the immutable result Artifact',
    async (_kind, declaration) => {
      const fixture = await createBaseFixture();
      const pair = await candidatePair(fixture, [], null, declaration);
      const request = activationRequest(pair);
      const config = configurationService();
      const replaceResidentWork = vi.fn();
      const activation = createWorkerEnvironmentActivation({
        runtimeEffects: {
          inspectImage: async () => ({
            imageDigest: IMAGE_DIGEST,
            layout: LAYOUT,
            layoutDigest: `sha256:${'f'.repeat(64)}`,
            environmentDefaults: { defaultsDigest: DEFAULTS_DIGEST, values: {} },
          }),
        },
        configFilesForActor: () => config.files,
        coreDb: fixture.coreDb,
        ...admittedActivationStorage(fixture.coreDb),
        now: () => NOW,
        preparation: { readResolved: () => pair },
        reloadRuntimeConfig: () => reloadResult('applied'),
        replaceResidentWork,
        requireCurrentAdministrator: vi.fn(),
        store: fixture.store,
      });

      const first = await activation.activate({ actor: ACTOR }, request);
      await fixture.store.createTurn(
        fixture.administrationWorkspaceId,
        fixture.administrationThreadId,
        'Later administration work',
        { kind: 'user', id: ACTOR.userId }
      );
      const replay = await activation.activate({ actor: ACTOR }, request);

      expect(first).toEqual(replay);
      expect(first).toMatchObject({
        affected: [],
        configuration: { fileId: CONFIGURATION.fileId, revision: WRITTEN_REVISION },
      });
      expect(config.updateFile).toHaveBeenCalledTimes(1);
      expect(replaceResidentWork).not.toHaveBeenCalled();
      expect(parse(config.readContent())).toMatchObject({
        displayName: 'Worker Fixture',
        runtime: { image: PINNED_IMAGE },
      });
      const activationArtifacts = fixture.store
        .listArtifacts(fixture.administrationWorkspaceId)
        .filter((artifact) => artifact.title === 'Worker environment activation result');
      expect(activationArtifacts).toHaveLength(1);
      expect(JSON.parse(activationArtifacts[0]!.content.body)).toEqual(first);
    }
  );

  it.each(['absent', 'stale-defaults', 'wrong-image'] as const)(
    'refuses %s fresh inspection before admission or configuration effects',
    async (variant) => {
      const fixture = await createBaseFixture();
      const pair = await candidatePair(fixture, [], null);
      const config = configurationService();
      const replaceResidentWork = vi.fn();
      const activation = createWorkerEnvironmentActivation({
        runtimeEffects: {
          inspectImage: async () => ({
            imageDigest: variant === 'wrong-image' ? `sha256:${'f'.repeat(64)}` : IMAGE_DIGEST,
            layout: LAYOUT,
            layoutDigest: `sha256:${'f'.repeat(64)}`,
            ...(variant === 'absent'
              ? {}
              : {
                  environmentDefaults: {
                    defaultsDigest:
                      variant === 'stale-defaults'
                        ? `sha256:${createHash('sha256')
                            .update(JSON.stringify({ NEW_SETTING: 'changed' }))
                            .digest('hex')}`
                        : DEFAULTS_DIGEST,
                    values: variant === 'stale-defaults' ? { NEW_SETTING: 'changed' } : {},
                  },
                }),
          }),
        },
        configFilesForActor: () => config.files,
        coreDb: fixture.coreDb,
        ...admittedActivationStorage(fixture.coreDb),
        now: () => NOW,
        preparation: { readResolved: () => pair },
        reloadRuntimeConfig: () => reloadResult('applied'),
        replaceResidentWork,
        requireCurrentAdministrator: vi.fn(),
        store: fixture.store,
      });
      await expect(
        activation.activate({ actor: ACTOR }, activationRequest(pair))
      ).rejects.toMatchObject({ code: 'candidate_conflict' });
      expect(config.updateFile).not.toHaveBeenCalled();
      expect(replaceResidentWork).not.toHaveBeenCalled();
      expect(
        readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
          sqlite
            .prepare('SELECT native_environment_json AS environment FROM worker_image_settlements')
            .get()
        )
      ).toEqual({ environment: null });
    }
  );

  it('binds explicit non-secret admission to exact image/default confirmation before inspection', async () => {
    const fixture = await createBaseFixture();
    const pair = await candidatePair(fixture, [], null);
    const request = activationRequest(pair);
    const config = configurationService();
    const inspectImage = vi.fn();
    const activation = createWorkerEnvironmentActivation({
      runtimeEffects: { inspectImage },
      configFilesForActor: () => config.files,
      coreDb: fixture.coreDb,
      ...admittedActivationStorage(fixture.coreDb),
      now: () => NOW,
      preparation: { readResolved: () => pair },
      reloadRuntimeConfig: () => reloadResult('applied'),
      replaceResidentWork: vi.fn(),
      requireCurrentAdministrator: vi.fn(),
      store: fixture.store,
    });
    request.confirmation = workerEnvironmentActivationConfirmation({
      ...request,
      image: {
        digest: `sha256:${'e'.repeat(64)}`,
        environmentDefaults: { defaultsDigest: DEFAULTS_DIGEST },
      },
    });
    await expect(activation.activate({ actor: ACTOR }, request)).rejects.toMatchObject({
      code: 'candidate_conflict',
    });
    expect(inspectImage).not.toHaveBeenCalled();
    expect(config.updateFile).not.toHaveBeenCalled();
  });

  it.each(['administrator', 'revision'] as const)(
    'rechecks %s after fresh inspection and before admitting raw values',
    async (variant) => {
      const fixture = await createBaseFixture();
      const pair = await candidatePair(fixture, [], null);
      const config = configurationService();
      let revoked = false;
      const activation = createWorkerEnvironmentActivation({
        runtimeEffects: {
          inspectImage: async (input) => {
            input.authorize();
            if (variant === 'administrator') revoked = true;
            else {
              const source = config.readFile(CONFIGURATION.fileId);
              config.readFile.mockReturnValue({
                ...source,
                file: { ...source.file, revision: WRITTEN_REVISION },
              });
            }
            return {
              imageDigest: IMAGE_DIGEST,
              layout: LAYOUT,
              layoutDigest: `sha256:${'f'.repeat(64)}`,
              environmentDefaults: { defaultsDigest: DEFAULTS_DIGEST, values: {} },
            };
          },
        },
        configFilesForActor: () => config.files,
        coreDb: fixture.coreDb,
        ...admittedActivationStorage(fixture.coreDb),
        now: () => NOW,
        preparation: { readResolved: () => pair },
        reloadRuntimeConfig: () => reloadResult('applied'),
        replaceResidentWork: vi.fn(),
        requireCurrentAdministrator: () => {
          if (revoked) throw new Error('administrator revoked');
        },
        store: fixture.store,
      });
      await expect(
        activation.activate({ actor: ACTOR }, activationRequest(pair))
      ).rejects.toThrow();
      expect(config.updateFile).not.toHaveBeenCalled();
      expect(
        readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
          sqlite
            .prepare('SELECT native_environment_json AS environment FROM worker_image_settlements')
            .get()
        )
      ).toEqual({ environment: null });
    }
  );

  it('returns null configuration after a write fails following confirmed admission', async () => {
    const fixture = await createBaseFixture();
    const pair = await candidatePair(fixture, [], null);
    const request = activationRequest(pair);
    const config = configurationService();
    const initialContent = config.readContent();
    config.updateFile.mockImplementation(() => {
      throw new Error('configuration write unavailable');
    });
    const reloadRuntimeConfig = vi.fn(() => reloadResult('applied'));
    const replaceResidentWork = vi.fn();
    const inspectImage = vi.fn(async () => ({
      imageDigest: IMAGE_DIGEST,
      layout: LAYOUT,
      layoutDigest: `sha256:${'f'.repeat(64)}`,
      environmentDefaults: { defaultsDigest: DEFAULTS_DIGEST, values: {} },
    }));
    const activation = createWorkerEnvironmentActivation({
      runtimeEffects: { inspectImage },
      configFilesForActor: () => config.files,
      coreDb: fixture.coreDb,
      ...admittedActivationStorage(fixture.coreDb),
      now: () => NOW,
      preparation: { readResolved: () => pair },
      reloadRuntimeConfig,
      replaceResidentWork,
      requireCurrentAdministrator: vi.fn(),
      store: fixture.store,
    });

    const response = await activation.activate({ actor: ACTOR }, request);
    expect(response).toMatchObject({ configuration: null, affected: [], replaceNow: null });
    expect(config.updateFile).toHaveBeenCalledTimes(1);
    expect(config.readContent()).toBe(initialContent);
    expect(config.readFile(CONFIGURATION.fileId).file.revision).toBe(CONFIG_REVISION);
    expect(
      readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
        readAdmittedWorkerImageEnvironment({ sqlite }, IMAGE_DIGEST)
      )
    ).toEqual({
      imageDigest: IMAGE_DIGEST,
      defaultsDigest: DEFAULTS_DIGEST,
      values: {},
    });
    expect(reloadRuntimeConfig).not.toHaveBeenCalled();
    expect(replaceResidentWork).not.toHaveBeenCalled();
    expect(await activation.activate({ actor: ACTOR }, request)).toEqual(response);
    expect(config.updateFile).toHaveBeenCalledTimes(1);
    expect(inspectImage).toHaveBeenCalledTimes(1);
    const artifacts = fixture.store
      .listArtifacts(fixture.administrationWorkspaceId)
      .filter((artifact) => artifact.title === 'Worker environment activation result');
    expect(artifacts).toHaveLength(1);
    expect(JSON.parse(artifacts[0]!.content.body)).toEqual(response);
  });

  it('never repeats configuration effects after a result-Artifact write failure', async () => {
    const fixture = await createBaseFixture();
    const pair = await candidatePair(fixture, [], null);
    const request = activationRequest(pair);
    const config = configurationService();
    const activation = createWorkerEnvironmentActivation({
      runtimeEffects: {
        inspectImage: async () => ({
          imageDigest: IMAGE_DIGEST,
          layout: LAYOUT,
          layoutDigest: `sha256:${'f'.repeat(64)}`,
          environmentDefaults: { defaultsDigest: DEFAULTS_DIGEST, values: {} },
        }),
      },
      configFilesForActor: () => config.files,
      coreDb: fixture.coreDb,
      ...admittedActivationStorage(fixture.coreDb),
      now: () => NOW,
      preparation: { readResolved: () => pair },
      reloadRuntimeConfig: () => reloadResult('applied'),
      replaceResidentWork: vi.fn(),
      requireCurrentAdministrator: vi.fn(),
      store: fixture.store,
    });
    vi.spyOn(fixture.store, 'createArtifact').mockImplementationOnce(() => {
      throw new Error('durable result unavailable');
    });

    await expect(activation.activate({ actor: ACTOR }, request)).rejects.toThrow(
      'durable result unavailable'
    );
    await expect(activation.activate({ actor: ACTOR }, request)).rejects.toMatchObject({
      code: 'recovery_required',
    });
    expect(config.updateFile).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'rejects a stale configuration SHA before creating an activation Turn with already-pinned=%s',
    async (alreadyPinned) => {
      const fixture = await createBaseFixture();
      const pair = await candidatePair(fixture, [], null);
      const request = activationRequest(pair);
      const config = configurationService(alreadyPinned);
      config.readFile.mockImplementation(() => ({
        content: config.readContent(),
        file: {
          exists: true,
          id: CONFIGURATION.fileId,
          kind: 'agent',
          path: `DATA_ROOT/config/${CONFIGURATION.fileId}`,
          revision: WRITTEN_REVISION,
          updatedAt: NOW,
        },
      }));
      const activation = createWorkerEnvironmentActivation({
        runtimeEffects: {
          inspectImage: async () => ({
            imageDigest: IMAGE_DIGEST,
            layout: LAYOUT,
            layoutDigest: `sha256:${'f'.repeat(64)}`,
            environmentDefaults: { defaultsDigest: DEFAULTS_DIGEST, values: {} },
          }),
        },
        configFilesForActor: () => config.files,
        coreDb: fixture.coreDb,
        ...admittedActivationStorage(fixture.coreDb),
        now: () => NOW,
        preparation: { readResolved: () => pair },
        reloadRuntimeConfig: () => reloadResult('applied'),
        replaceResidentWork: vi.fn(),
        requireCurrentAdministrator: vi.fn(),
        store: fixture.store,
      });

      await expect(activation.activate({ actor: ACTOR }, request)).rejects.toMatchObject({
        code: 'revision_conflict',
      });
      expect(config.updateFile).not.toHaveBeenCalled();
      expect(
        fixture.store.listThreadTurns(
          fixture.administrationWorkspaceId,
          fixture.administrationThreadId
        )
      ).toEqual([]);
    }
  );

  it('derives the sole complete sharing group and denies a different responsible user', async () => {
    const fixture = await createResidentFixture();
    const deriveAffectedStorage = createWorkerEnvironmentAffectedStorageDeriver({
      coreDb: fixture.coreDb,
      store: fixture.store,
    });
    const input = {
      actor: ACTOR,
      configuration: CONFIGURATION,
      replaceNow: fixture.replaceNow,
      target: TARGET,
    };

    expect(deriveAffectedStorage(input)).toEqual([
      { expectedRevision: fixture.bindingRevision, storageRef: fixture.storageRef },
    ]);
    // RAW-SQL(corruption): The contributor has a foreign responsible user; the writer verifies the original contributor authority.
    mutateAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
      sqlite
        .prepare(
          `UPDATE worker_storage_contributors
         SET responsible_user_id = 'usr_00000000-0000-73d4-904a-d4c4b905df7c'
         WHERE storage_ref = ?`
        )
        .run(fixture.storageRef)
    );
    expect(() => deriveAffectedStorage(input)).toThrow(
      'resident Worker environment source audience is unavailable'
    );
  });

  it.each([
    [false, 'applied'],
    [true, 'applied'],
    [true, 'failed'],
  ] as const)(
    'reports replacement uncertainty with already-pinned=%s and reload=%s',
    async (alreadyPinned, reloadStatus) => {
      const resident = await createResidentFixture();
      const pair = await candidatePair(
        resident,
        [{ expectedRevision: resident.bindingRevision, storageRef: resident.storageRef }],
        resident.replaceNow
      );
      const request = activationRequest(pair);
      const config = configurationService(alreadyPinned);
      const replaceResidentWork = vi.fn(async () => {
        throw new Error('ordinary successor outcome unavailable');
      });
      const activation = createWorkerEnvironmentActivation({
        runtimeEffects: {
          inspectImage: async () => ({
            imageDigest: IMAGE_DIGEST,
            layout: LAYOUT,
            layoutDigest: `sha256:${'f'.repeat(64)}`,
            environmentDefaults: { defaultsDigest: DEFAULTS_DIGEST, values: {} },
          }),
        },
        configFilesForActor: () => config.files,
        coreDb: resident.coreDb,
        ...admittedActivationStorage(resident.coreDb),
        now: () => NOW,
        preparation: { readResolved: () => pair },
        reloadRuntimeConfig: () => reloadResult(reloadStatus),
        replaceResidentWork,
        requireCurrentAdministrator: vi.fn(),
        store: resident.store,
      });

      const response = await activation.activate({ actor: ACTOR }, request);

      expect(response.configuration).toEqual({
        fileId: CONFIGURATION.fileId,
        revision: alreadyPinned ? CONFIG_REVISION : WRITTEN_REVISION,
      });
      expect(config.updateFile).toHaveBeenCalledTimes(alreadyPinned ? 0 : 1);
      if (alreadyPinned)
        expect(config.readFile(CONFIGURATION.fileId).file.revision).toBe(CONFIG_REVISION);
      expect(response.affected).toEqual([
        {
          disposition: reloadStatus === 'applied' ? 'unknown' : 'unchanged',
          expectedRevision: resident.bindingRevision,
          storageRef: resident.storageRef,
        },
      ]);
      if (reloadStatus === 'failed') {
        expect(replaceResidentWork).not.toHaveBeenCalled();
        return;
      }
      expect(replaceResidentWork).toHaveBeenCalledWith(
        expect.objectContaining({
          configuration: response.configuration,
          residentMembers: [{ threadId: resident.replaceNow.threadId, turnId: null }],
          replaceNow: resident.replaceNow,
        })
      );
    }
  );
});

interface ResidentFixture extends BaseFixture {
  readonly bindingRevision: number;
  readonly replaceNow: WorkerEnvironmentReplaceNow;
  readonly storageRef: string;
  readonly workspaceId: string;
}

/** Adds one attached retained association and its exact durable Sandbox sharing-group joins. */
async function createResidentFixture(): Promise<ResidentFixture> {
  const fixture = await createBaseFixture();
  const workspace = fixture.store.listWorkspaces().find((candidate) => candidate.kind === 'code');
  const thread = workspace ? fixture.store.listThreads(workspace.id)[0] : undefined;
  if (!workspace || !thread) throw new Error('Expected Demo Workspace fixture.');
  recordWorkspaceOwnerMembership({
    coreDb: fixture.coreDb,
    ownerUserId: ACTOR.userId,
    workspaceId: workspace.id,
  });
  const { coreDb } = fixture;
  const target = await recordTestNativeRuntimeTarget(coreDb, 'target_activation', {
    identityId: 'identity_activation',
    allocationAt: NOW,
    readyAt: NOW,
  });
  const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
  const workspaceId = workspace.id;
  const scope = nativeProductScope(coreDb.dataRoot, { kind: 'workspace', workspaceId });
  await getControlStoreWorkerClient().open({
    database: `workspace:${scope.path}`,
    path: scope.path,
    dataRoot: coreDb.dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  const agentSessionId = testEntityId('as', 'agent_session_activation');
  const turnId = testEntityId('tu', 'resident-activation-setup');
  const attemptId = testEntityId('attempt', 'resident-activation-setup');
  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: 'resident-activation-setup',
    requestedAgentId: TARGET.agentId,
    workspaceId,
    threadId: thread.id,
    turnId,
    inputRef: schedulerFixtureInput(workspaceId, turnId, 'Prepare a retained Worker environment.'),
    triggerActor: { kind: 'user', id: ACTOR.userId },
    now: () => NOW,
  });
  recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId,
    agentSessionId,
    inputRef: 'resident-activation-package',
    bindingRef: 'sandbox_binding_activation',
    now: () => NOW,
  });
  const authorizeContributor = () => true;
  const attachmentOwner = {
    attemptId,
    target,
    read: owner.read,
    write: owner.writeStorageAttachment,
    authorizeContributor,
    placement: {
      ...TEST_NANOHOST_PROVIDER_READINESS,
      createOperationId: `create:${attemptId}`,
      createPayloadDigest: `sha256:${'e'.repeat(64)}`,
      createDeadline: '2099-01-01T00:00:00.000Z',
      providerRequestUuid: null,
      projection: {
        sandboxBindingRef: 'sandbox_binding_activation',
        sandboxIntegrationBindingRef: 'sandbox_integration_activation',
        sandboxCompatibilityKey: `sha256:${'f'.repeat(64)}`,
        imageDigest: IMAGE_DIGEST,
        environmentClass: 'shared-worker',
        maxOpenSessions: 2,
        maxHarnesses: 2,
        maxActiveTurns: 1,
      },
    },
    isCurrentAttempt: () => requireSchedulerExecutionAttempt(coreDb, attemptId).phase === 'open',
  };
  const reserved = await createAndReserveWorkerStorageAttachment(
    coreDb,
    {
      agentSessionId,
      authorizeContributor,
      deploymentId: target.deploymentId,
      layout: LAYOUT,
      now: NOW,
      purpose: 'work',
      responsibleUserId: ACTOR.userId,
      runtimeTargetId: target.targetId,
      threadId: thread.id,
      workspaceId,
    },
    attachmentOwner
  );
  const original = readAdmittedTestNanoHost(coreDb, (sqlite) =>
    getWorkerStoragePlacement({ sqlite }, { createAttemptId: attemptId })
  );
  if (!original) throw new Error('Activation fixture has no original Sandbox placement.');
  const { projection } = attachmentOwner.placement;
  const targets = reserved.targets.map((target) => ({ ...target, initialized: true }));
  const attached = await activateWorkerStorageAttachment(
    coreDb,
    {
      attachmentGeneration: reserved.attachmentGeneration,
      expectedRevision: reserved.revision,
      sandboxBindingRef: projection.sandboxBindingRef,
      storageRef: reserved.storageRef,
      targets,
      now: NOW,
      createSuccess: {
        original,
        connectionGeneration: target.connectionGeneration,
        result: {
          sandboxId: original.providerAddress,
          state: original.providerAddress,
          providerNativeId: `native:${original.sandboxRuntimeId}`,
          storage: {
            storageRef: reserved.storageRef,
            attachmentGeneration: reserved.attachmentGeneration,
            layoutDigest: reserved.layoutDigest,
            scopeDigest: reserved.scopeDigest,
            targets: targets.map(({ target, volumeRef, initialized }) => ({
              target,
              volumeRef,
              initialized,
            })),
          },
        },
      },
    },
    attachmentOwner
  );
  await createNanoHostHarnessRuntime(owner, {
    adapterId: 'codex',
    adapterVersion: '1',
    harnessBindingRef: 'harness_binding_activation',
    harnessCompatibilityKey: 'a'.repeat(64),
    harnessInstanceId: 'harness_activation',
    imageDigest: projection.imageDigest,
    originPhysicalEpoch: original.originHostEpochId,
    runtimeTargetId: original.runtimeTargetId,
    sandboxBindingRef: projection.sandboxBindingRef,
    sandboxCompatibilityKey: projection.sandboxCompatibilityKey,
    sandboxIntegrationBindingRef: projection.sandboxIntegrationBindingRef,
    sandboxRuntimeId: original.sandboxRuntimeId,
    timestamp: NOW,
  });
  await openNanoHostAgentSessionBinding(owner, {
    agentSessionCompatibilityKey: 'b'.repeat(64),
    agentSessionId,
    agentSessionRuntimeBindingId: 'binding_activation',
    effectiveSetupGeneration: 1,
    harnessInstanceId: 'harness_activation',
    threadId: thread.id,
    timestamp: NOW,
    workspaceId: workspace.id,
  });
  await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
    attemptId,
    cause: 'fixture-no-worker-submitted',
    noOutstandingEffects: true,
    now: () => NOW,
  });
  return {
    ...fixture,
    bindingRevision: attached.revision,
    replaceNow: {
      prompt: 'Continue the work with the prepared image.',
      threadId: thread.id,
      workspaceId: workspace.id,
    },
    storageRef: attached.storageRef,
    workspaceId: workspace.id,
  };
}
