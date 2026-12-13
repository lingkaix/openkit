import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { getLocalUserId } from '../auth/identity.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import {
  createTestServerThread,
  createTestServerWorkStore,
} from '../test-support/server-work-store.js';
import { disposeTestStore } from '../test-support/store.js';
import type { ExecutionStepControl } from './execution-step-journal.js';
import { commandInputHash } from './idempotent-command.js';
import { workerEnvironmentEffectRequestId } from './nanohost-effect-identity.js';
import {
  NanoHostEffectNotEnqueuedError,
  type NanoHostResultOnlyExpectation,
  type NanoHostSessionDispatch,
  type NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import {
  createWorkerEnvironmentRuntimeEffects,
  parseNanoHostImageInspection,
  workerEnvironmentPreparationIdentity,
} from './worker-environment-runtime-effects.js';
import type { WorkerStorageBinding } from './worker-storage-bindings.js';
import { workerStorageLayoutDigest, workerStorageScopeDigest } from './worker-storage-bindings.js';

const CANDIDATE = {
  artifactId: 'artifact_worker_environment',
  artifactVersion: 1,
  contentDigest: `sha256:${'c'.repeat(64)}`,
} as const;
const IMAGE = {
  kind: 'reference',
  pullPolicy: 'if-not-present',
  ref: 'registry.example.com/openkit/worker:test',
} as const satisfies AgentEnvironmentPackage['runtime']['image'];
const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;
const IMAGE_INSPECTION = {
  releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
  digest: IMAGE_DIGEST,
  platform: { architecture: 'arm64', os: 'linux' },
  storageLayout: {
    family: 'openkit-worker',
    gid: 1000,
    targets: [{ target: '/sandbox' }, { target: '/workspace' }],
    uid: 1000,
    version: '1',
    workingDirectory: '/workspace',
  },
} as const;

/** Creates a dispatcher double speaking the object exchange while retaining exact effect-shaped
 * requests: each object call is translated back into the recorded request shape so the
 * preparation-classification assertions stay exact. */
function createDispatch(
  effect: (request: NanoHostSessionEffectRequest) => Promise<unknown>,
  expectResultOnly?: (
    expectations: readonly NanoHostResultOnlyExpectation[]
  ) => Promise<{ readonly kind: 'image.acquire' | 'image.build'; readonly result: unknown }>
): NanoHostSessionDispatch {
  const objectExchange = {
    async runImageObject(call: {
      readonly objectId: string;
      readonly operation: 'image.acquire' | 'image.build' | 'image.inspect';
      readonly spec: Record<string, unknown> & { readonly operation: string };
      readonly settlementMeta?: unknown;
      readonly imageExecution?: unknown;
      readonly authorize?: () => void;
    }): Promise<unknown> {
      const { operation, ...rest } = call.spec;
      const input =
        operation === 'acquire'
          ? { imageReference: rest.imageReference }
          : operation === 'inspect'
            ? { imageDigest: rest.imageDigest }
            : rest;
      return effect({
        kind: call.operation,
        requestId: call.objectId,
        input,
        ...(call.settlementMeta ? { imageSettlement: call.settlementMeta } : {}),
        ...(call.imageExecution ? { imageExecution: call.imageExecution } : {}),
      } as NanoHostSessionEffectRequest);
    },
    async recoverImageObject(call: {
      readonly objectId: string;
      readonly operation: 'image.acquire' | 'image.build';
      readonly settlementMeta?: unknown;
    }): Promise<unknown> {
      if (!expectResultOnly) throw new Error('Unexpected image object recovery.');
      const recovered = await expectResultOnly([
        {
          kind: call.operation,
          requestId: call.objectId,
          ...(call.settlementMeta ? { imageSettlement: call.settlementMeta } : {}),
        } as NanoHostResultOnlyExpectation,
      ]);
      return recovered.result;
    },
    async runStorageObject(call: {
      readonly objectId: string;
      readonly operation: string;
      readonly spec: Record<string, unknown>;
    }): Promise<unknown> {
      return effect({
        kind: call.operation,
        requestId: call.objectId,
        input: call.spec,
      } as NanoHostSessionEffectRequest);
    },
  };
  return {
    objectExchange,
    async route() {},
  } as unknown as NanoHostSessionDispatch;
}

describe('Worker environment runtime effects', () => {
  it('binds prepare and restart settlement to the immutable authored candidate', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-image-effects-'));
    const coreDb = openCoreDb(root);
    onTestFinished(async () => {
      coreDb.sqlite.close();
      await disposeTestStore(root);
    });
    applyMigrations(coreDb);
    // Real Server history supplies provenance without inventing a Workspace or identity.
    const actor: ExecutionStepControl['actor'] = { kind: 'user', id: ensureLocalUser(coreDb) };
    const store = await createTestServerWorkStore(coreDb);
    const thread = await createTestServerThread(
      store,
      coreDb,
      'Administrative image preparation',
      'conversation'
    );
    const publicationTurn = await store.createServerTurn(
      thread.id,
      'Prepare the authored image.',
      actor
    );
    expect(getLocalUserId(coreDb)).toBe(actor.id);
    expect(
      (await createTestServerWorkStore(coreDb)).getServerTurn(thread.id, publicationTurn.id)
    ).toMatchObject({
      id: publicationTurn.id,
      owner: { kind: 'server' },
      triggerActor: actor,
    });
    const authorize = () => true;
    const requests: NanoHostSessionEffectRequest[] = [];
    const expectations: NanoHostResultOnlyExpectation[][] = [];
    const dispatch = createDispatch(
      async (request) => {
        requests.push(request);
        return request.kind === 'image.acquire' ? { digest: IMAGE_DIGEST } : IMAGE_INSPECTION;
      },
      async (items) => {
        expectations.push([...items]);
        return { kind: 'image.acquire', result: { digest: IMAGE_DIGEST } };
      }
    );
    const effects = createWorkerEnvironmentRuntimeEffects(dispatch, TEST_WORKER_RELEASE_IDENTITY);
    const identity = workerEnvironmentPreparationIdentity(CANDIDATE, IMAGE);

    await expect(
      effects.prepareImage({
        actor,
        workId: publicationTurn.id,
        authorize: () => false,
        candidate: CANDIDATE,
        image: IMAGE,
      })
    ).rejects.toThrow('not authorized');
    expect(requests).toEqual([]);

    await expect(
      effects.prepareImage({
        actor,
        workId: publicationTurn.id,
        authorize,
        candidate: CANDIDATE,
        image: IMAGE,
      })
    ).resolves.toMatchObject({ imageDigest: IMAGE_DIGEST });
    expect(requests).toEqual([
      {
        input: { imageReference: IMAGE.ref },
        kind: 'image.acquire',
        imageExecution: { actor, workId: publicationTurn.id, authorize },
        imageSettlement: {
          authoredArtifactId: CANDIDATE.artifactId,
          authoredArtifactVersion: 1,
          authoredContentDigest: CANDIDATE.contentDigest,
          inputDigest: commandInputHash(IMAGE),
          operation: 'image.acquire',
        },
        requestId: workerEnvironmentEffectRequestId(identity, 'image.acquire'),
      },
      {
        input: { imageDigest: IMAGE_DIGEST },
        kind: 'image.inspect',
        requestId: workerEnvironmentEffectRequestId(identity, 'image.inspect'),
      },
    ]);

    requests.length = 0;
    await expect(
      effects.recoverImageEffect({ candidate: CANDIDATE, image: IMAGE, operation: 'image.acquire' })
    ).resolves.toEqual({ digest: IMAGE_DIGEST });
    expect(requests).toEqual([]);
    expect(expectations).toEqual([
      [
        {
          kind: 'image.acquire',
          imageSettlement: {
            authoredArtifactId: CANDIDATE.artifactId,
            authoredArtifactVersion: 1,
            authoredContentDigest: CANDIDATE.contentDigest,
            inputDigest: commandInputHash(IMAGE),
            operation: 'image.acquire',
          },
          requestId: workerEnvironmentEffectRequestId(identity, 'image.acquire'),
        },
      ],
    ]);
    expect(
      workerEnvironmentPreparationIdentity({ ...CANDIDATE, artifactId: 'artifact_other' }, IMAGE)
    ).not.toBe(identity);
    expect(() =>
      workerEnvironmentPreparationIdentity({ ...CANDIDATE, artifactVersion: 2 }, IMAGE)
    ).toThrow('lineage is invalid');
  });

  it('acquires an exact local digest before inspection and stops when acquisition fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-image-local-effects-'));
    const coreDb = openCoreDb(root);
    onTestFinished(async () => {
      coreDb.sqlite.close();
      await disposeTestStore(root);
    });
    applyMigrations(coreDb);
    // Keep the same recorded caller when the controlled Host reports mismatch or failure.
    const actor: ExecutionStepControl['actor'] = { kind: 'user', id: ensureLocalUser(coreDb) };
    const store = await createTestServerWorkStore(coreDb);
    const thread = await createTestServerThread(
      store,
      coreDb,
      'Administrative local image preparation',
      'conversation'
    );
    const publicationTurn = await store.createServerTurn(
      thread.id,
      'Prepare the exact local image.',
      actor
    );
    expect(getLocalUserId(coreDb)).toBe(actor.id);
    expect(
      (await createTestServerWorkStore(coreDb)).getServerTurn(thread.id, publicationTurn.id)
    ).toMatchObject({
      id: publicationTurn.id,
      owner: { kind: 'server' },
      triggerActor: actor,
    });
    const authorize = () => true;
    const localImage = {
      kind: 'reference',
      pullPolicy: 'never',
      ref: IMAGE_DIGEST,
    } as const satisfies AgentEnvironmentPackage['runtime']['image'];
    const requests: NanoHostSessionEffectRequest[] = [];
    const effects = createWorkerEnvironmentRuntimeEffects(
      createDispatch(async (request) => {
        requests.push(request);
        return request.kind === 'image.acquire' ? { digest: IMAGE_DIGEST } : IMAGE_INSPECTION;
      }),
      TEST_WORKER_RELEASE_IDENTITY
    );
    const identity = workerEnvironmentPreparationIdentity(CANDIDATE, localImage);

    await expect(
      effects.prepareImage({
        actor,
        workId: publicationTurn.id,
        authorize,
        candidate: CANDIDATE,
        image: localImage,
      })
    ).resolves.toMatchObject({ imageDigest: IMAGE_DIGEST });
    expect(requests).toEqual([
      {
        input: { imageReference: IMAGE_DIGEST },
        kind: 'image.acquire',
        imageExecution: { actor, workId: publicationTurn.id, authorize },
        imageSettlement: {
          authoredArtifactId: CANDIDATE.artifactId,
          authoredArtifactVersion: 1,
          authoredContentDigest: CANDIDATE.contentDigest,
          inputDigest: commandInputHash(localImage),
          operation: 'image.acquire',
        },
        requestId: workerEnvironmentEffectRequestId(identity, 'image.acquire'),
      },
      {
        input: { imageDigest: IMAGE_DIGEST },
        kind: 'image.inspect',
        requestId: workerEnvironmentEffectRequestId(identity, 'image.inspect'),
      },
    ]);

    const mismatchedRequests: NanoHostSessionEffectRequest[] = [];
    const mismatchedEffects = createWorkerEnvironmentRuntimeEffects(
      createDispatch(async (request) => {
        mismatchedRequests.push(request);
        return { digest: `sha256:${'e'.repeat(64)}` };
      }),
      TEST_WORKER_RELEASE_IDENTITY
    );
    await expect(
      mismatchedEffects.prepareImage({
        actor,
        workId: publicationTurn.id,
        authorize: () => true,
        candidate: CANDIDATE,
        image: localImage,
      })
    ).rejects.toThrow('local image acquisition returned a different digest');
    expect(mismatchedRequests.map((request) => request.kind)).toEqual(['image.acquire']);

    const failedRequests: NanoHostSessionEffectRequest[] = [];
    const failingEffects = createWorkerEnvironmentRuntimeEffects(
      createDispatch(async (request) => {
        failedRequests.push(request);
        throw new Error('exact local image is unavailable');
      }),
      TEST_WORKER_RELEASE_IDENTITY
    );
    await expect(
      failingEffects.prepareImage({
        actor,
        workId: publicationTurn.id,
        authorize: () => true,
        candidate: CANDIDATE,
        image: localImage,
      })
    ).rejects.toThrow('exact local image is unavailable');
    expect(failedRequests.map((request) => request.kind)).toEqual(['image.acquire']);
  });

  it('parses capacity and conflicts mismatched host association facts', async () => {
    const layout = {
      family: IMAGE_INSPECTION.storageLayout.family,
      version: IMAGE_INSPECTION.storageLayout.version,
      uid: IMAGE_INSPECTION.storageLayout.uid,
      gid: IMAGE_INSPECTION.storageLayout.gid,
      workingDirectory: IMAGE_INSPECTION.storageLayout.workingDirectory,
      platform: IMAGE_INSPECTION.platform,
      targets: IMAGE_INSPECTION.storageLayout.targets,
    };
    const binding = {
      attachmentGeneration: 2,
      contributors: [],
      createdAt: '2026-09-11T00:00:00.000Z',
      reservationLaunchId: null,
      currentSandboxBindingRef: null,
      currentThreadId: null,
      currentWorkSlotRef: null,
      deploymentId: 'deployment_test',
      layout,
      layoutDigest: workerStorageLayoutDigest(layout),
      purgedAt: null,
      revision: 4,
      runtimeTargetId: 'target_test',
      scopeDigest: workerStorageScopeDigest('workspace_test'),
      state: 'idle',
      storageRef: 'wst_00000000-0000-746a-bd34-30778524d47b',
      targets: [
        { active: true, initialized: true, target: '/sandbox', volumeRef: 'wsv_sandbox' },
        { active: true, initialized: true, target: '/workspace', volumeRef: 'wsv_workspace' },
      ],
      updatedAt: '2026-09-11T00:00:00.000Z',
      workspaceId: 'workspace_test',
    } satisfies WorkerStorageBinding;
    const dispatch = createDispatch(async () => ({
      note: 'ignored',
      attachment: {
        generation: 2,
        sandboxId: 'sbxi_01890f3e-0000-7000-8000-000000000001',
        note: 'ignored',
      },
      capacity: { availableBytes: 2048, totalBytes: 4096, note: 'ignored' },
      layoutDigest: binding.layoutDigest,
      scopeDigest: `sha256:${'f'.repeat(64)}`,
      state: 'available',
      storageRef: binding.storageRef,
      targets: binding.targets.map(({ initialized, target, volumeRef }) => ({
        note: 'ignored',
        initialized,
        target,
        volumeRef,
      })),
    }));
    const effects = createWorkerEnvironmentRuntimeEffects(dispatch, TEST_WORKER_RELEASE_IDENTITY);

    await expect(
      effects.inspectStorage({
        authorize: () => true,
        binding,
        commandRequestId: 'command_status',
      })
    ).resolves.toEqual({
      attachment: { generation: 2, sandboxId: 'sbxi_01890f3e-0000-7000-8000-000000000001' },
      capacity: { availableBytes: 2048, totalBytes: 4096 },
      layoutDigest: binding.layoutDigest,
      scopeDigest: `sha256:${'f'.repeat(64)}`,
      state: 'conflicted',
      storageRef: binding.storageRef,
      targets: binding.targets.map(({ initialized, target, volumeRef }) => ({
        initialized,
        target,
        volumeRef,
      })),
    });
  });

  it('strips purge additions and refuses missing association or unknown outcomes', async () => {
    const binding = {
      state: 'purge-pending',
      storageRef: 'wst_00000000-0000-746a-bd34-30778524d47b',
      attachmentGeneration: 2,
    } as WorkerStorageBinding;
    let result: Record<string, unknown> = {
      state: 'purged',
      storageRef: binding.storageRef,
      note: 'ignored',
    };
    const effects = createWorkerEnvironmentRuntimeEffects(
      createDispatch(async () => result),
      TEST_WORKER_RELEASE_IDENTITY
    );
    const request = { authorize: () => true, binding, commandRequestId: 'purge_test' };
    await expect(effects.purgeStorage(request)).resolves.toEqual({
      state: 'purged',
      storageRef: binding.storageRef,
    });
    for (const invalid of [
      { state: 'future', storageRef: binding.storageRef },
      { state: 'purged' },
    ]) {
      result = invalid;
      await expect(effects.purgeStorage(request)).rejects.toThrow();
    }
  });

  it.each(['not-enqueued', 'wrong-request', 'wrong-operation', 'delivery-unknown'] as const)(
    'classifies preparation refusal only with exact non-enqueue proof (%s)',
    async (failure) => {
      const requestId = workerEnvironmentEffectRequestId(
        workerEnvironmentPreparationIdentity(CANDIDATE, IMAGE),
        'image.acquire'
      );
      const original =
        failure === 'delivery-unknown'
          ? new Error('Delivery is unknown; retain the original fence.')
          : new NanoHostEffectNotEnqueuedError(
              failure === 'wrong-operation' ? 'image.build' : 'image.acquire',
              failure === 'wrong-request' ? '0'.repeat(64) : requestId
            );
      const effects = createWorkerEnvironmentRuntimeEffects(
        createDispatch(async () => {
          throw original;
        }),
        TEST_WORKER_RELEASE_IDENTITY
      );
      const prepared = effects.prepareImage({
        actor: { kind: 'user', id: 'fixture' },
        workId: 'fixture',
        authorize: () => true,
        candidate: CANDIDATE,
        image: IMAGE,
      });
      if (failure === 'not-enqueued')
        await expect(prepared).rejects.toMatchObject({ code: 'unavailable', cause: original });
      else await expect(prepared).rejects.toBe(original);
    }
  );

  it('propagates a refusal for a different operation with the same purge request ID', async () => {
    const binding = {
      state: 'purge-pending',
      storageRef: 'wst_00000000-0000-746a-bd34-30778524d47b',
      attachmentGeneration: 2,
    } as WorkerStorageBinding;
    const commandRequestId = 'purge_test';
    const requestId = workerEnvironmentEffectRequestId(commandRequestId, 'storage.purge');
    const refusal = new NanoHostEffectNotEnqueuedError('image.acquire', requestId);
    const effect = vi.fn(async () => {
      throw refusal;
    });
    const effects = createWorkerEnvironmentRuntimeEffects(
      createDispatch(effect),
      TEST_WORKER_RELEASE_IDENTITY
    );

    await expect(
      effects.purgeStorage({ authorize: () => true, binding, commandRequestId })
    ).rejects.toBe(refusal);
    expect(effect).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: 'storage.purge', requestId })
    );
  });

  it('refuses missing and unknown storage core facts after ignoring additions', async () => {
    const binding = {
      storageRef: 'wst_00000000-0000-746a-bd34-30778524d47b',
      attachmentGeneration: 2,
    } as WorkerStorageBinding;
    const core = {
      attachment: { generation: 2, sandboxId: 'sbxi_01890f3e-0000-7000-8000-000000000001' },
      capacity: { availableBytes: 1, totalBytes: 2 },
      layoutDigest: null,
      scopeDigest: null,
      state: 'missing',
      storageRef: binding.storageRef,
      targets: [{ initialized: true, target: '/workspace', volumeRef: 'wsv_test' }],
    };
    const { storageRef: _storageRef, ...missing } = core;
    for (const result of [
      missing,
      { ...core, state: 'future' },
      { ...core, capacity: { availableBytes: 3, totalBytes: 2 } },
      {
        ...core,
        attachment: { generation: 0, sandboxId: 'sbxi_01890f3e-0000-7000-8000-000000000001' },
      },
      { ...core, targets: [{ target: '/workspace', volumeRef: 'wsv_test' }] },
    ]) {
      const effects = createWorkerEnvironmentRuntimeEffects(
        createDispatch(async () => ({ ...result, note: 'ignored' })),
        TEST_WORKER_RELEASE_IDENTITY
      );
      await expect(
        effects.inspectStorage({ authorize: () => true, binding, commandRequestId: 'inspect_test' })
      ).rejects.toThrow();
    }
  });

  it('requires current authorization before storage effects', async () => {
    const effect = vi.fn(async () => ({}));
    const effects = createWorkerEnvironmentRuntimeEffects(
      createDispatch(effect),
      TEST_WORKER_RELEASE_IDENTITY
    );

    await expect(
      effects.inspectStorage({
        authorize: () => false,
        binding: {} as WorkerStorageBinding,
        commandRequestId: 'command_status',
      })
    ).rejects.toThrow('not authorized');
    await expect(
      effects.purgeStorage({
        authorize: () => false,
        binding: {} as WorkerStorageBinding,
        commandRequestId: 'command_purge',
      })
    ).rejects.toThrow('not authorized');
    expect(effect).not.toHaveBeenCalled();
  });
});

/** Locates an image envelope while leaving the literal values map outside metadata handling. */
function imageEnvelope(input: unknown, location: string): Record<string, unknown> {
  const paths: Record<string, (string | number)[]> = {
    outer: [],
    defaults: ['environmentDefaults'],
    platform: ['platform'],
    layout: ['storageLayout'],
    target: ['storageLayout', 'targets', 0],
  };
  let envelope = input;
  for (const key of paths[location]!) envelope = (envelope as Record<string, unknown>)[key];
  return envelope as Record<string, unknown>;
}

/** Shared NanoHost/NanoCore JCS vectors from the primary defaults settlement. */
describe('image environment defaults', () => {
  it.each([
    [{}, 'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a'],
    [
      { B: '', A: 'x=y\n' },
      'sha256:c80a567369da09cf9b70c49c5b2b16b392a94912d1726f2e88ecf1e5901cad4d',
    ],
  ])('pins the shared canonical defaults digest for %j', (values, defaultsDigest) => {
    expect(
      parseNanoHostImageInspection({
        ...IMAGE_INSPECTION,
        environmentDefaults: { defaultsDigest, values },
      })
    ).toMatchObject({ environmentDefaults: { defaultsDigest, values } });
  });

  it.each(['outer', 'defaults', 'platform', 'layout', 'target'])(
    'strips inert image metadata at %s',
    (location) => {
      const input = {
        ...IMAGE_INSPECTION,
        environmentDefaults: {
          defaultsDigest: 'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
          values: {},
        },
      };
      const extended = structuredClone(input);
      const envelope = imageEnvelope(extended, location);
      envelope.note = { future: 'inert' };
      expect(parseNanoHostImageInspection(extended)).toEqual(parseNanoHostImageInspection(input));
    }
  );

  it.each(['outer', 'defaults', 'platform', 'layout', 'target'])(
    'strips optional image metadata names at %s',
    (location) => {
      for (const key of [
        'requiredFeatures',
        'minCoreVersion',
        'command',
        'env',
        'runtimeEnvironment',
        'nativeEnvironment',
        'credentials',
        'credentialRef',
        'credentialDeclarations',
        'token',
        'process',
      ]) {
        const input = structuredClone({
          ...IMAGE_INSPECTION,
          environmentDefaults: {
            defaultsDigest:
              'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
            values: {},
          },
        });
        const envelope = imageEnvelope(input, location);
        envelope[key] = { description: 'inert metadata' };
        const baseline = structuredClone(input);
        delete imageEnvelope(baseline, location)[key];
        expect(parseNanoHostImageInspection(input), key).toEqual(
          parseNanoHostImageInspection(baseline)
        );
      }
    }
  );

  it('distinguishes unavailable inspection from verified empty defaults', () => {
    expect(parseNanoHostImageInspection(IMAGE_INSPECTION).environmentDefaults).toBeUndefined();
  });

  it.each([
    ['invalid name', { 'BAD-NAME': 'canary-default' }],
    ['long name', { ['A'.repeat(129)]: 'canary-default' }],
    ['NUL', { A: 'canary-default\0' }],
    ['invalid Unicode', { A: '\ud800' }],
    ['nonstring', { A: null }],
    ['entry count', Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`A${i}`, '']))],
    ['bytes', { A: 'x'.repeat(16377) }],
  ])(
    'refuses %s metadata even with a matching digest and value-free diagnostics',
    (_name, values) => {
      const sorted = Object.fromEntries(
        Object.entries(values as Record<string, unknown>).sort(([a], [b]) =>
          a.localeCompare(b, 'en')
        )
      );
      const defaultsDigest = `sha256:${createHash('sha256').update(JSON.stringify(sorted)).digest('hex')}`;
      try {
        parseNanoHostImageInspection({
          ...IMAGE_INSPECTION,
          environmentDefaults: { defaultsDigest, values },
        });
        throw new Error('accepted invalid metadata');
      } catch (error) {
        expect((error as Error).message).not.toContain('canary-default');
        expect((error as Error).message).not.toBe('accepted invalid metadata');
      }
    }
  );
  it('refuses digest mismatch while stripping an unknown envelope declaration', () => {
    expect(() =>
      parseNanoHostImageInspection({
        ...IMAGE_INSPECTION,
        environmentDefaults: { defaultsDigest: `sha256:${'0'.repeat(64)}`, values: {} },
      })
    ).toThrow();
    const core = {
      ...IMAGE_INSPECTION,
      environmentDefaults: {
        defaultsDigest: 'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
        values: {},
      },
    };
    expect(
      parseNanoHostImageInspection({
        ...core,
        environmentDefaults: {
          ...core.environmentDefaults,
          requiredFeatures: ['future.environment'],
        },
      })
    ).toEqual(parseNanoHostImageInspection(core));
  });
});
