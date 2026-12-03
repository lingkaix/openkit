import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fsPromises, { lstat, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { applyScopedMigrations } from '../storage/migrate.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  TEST_NANOHOST_PHYSICAL_EPOCH,
  TEST_NANOHOST_PROVIDER_READINESS,
} from '../test-support/nanohost-provider-readiness.js';
import { transitionTestNativeRuntimeTargetFields } from '../test-support/native-environment.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  createSchedulerExecutionAttempt,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import { stableNanoHostEffectJson } from './nanohost-effect-identity.js';
import { createNanoHostSessionDispatch } from './nanohost-session-dispatch.js';
import { removeNanoHostStagedExport } from './worker-governance-backend.js';
import {
  getWorkerStoragePlacement,
  prepareWorkerStorageContributor,
  projectWorkerStorageReservation,
} from './worker-storage-binding-records.js';

it('propagates completed export cleanup failure, preserves sibling bytes and permits removal retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openkit-export-lifetime-'));
  const coreDb = createTestCoreDb(root);
  const authority = createNanoHostTransportSessionAuthority();
  // Production serves the admitted Native owner; readiness and effects join it.
  const nativeStorage = await openAdmittedTestNanoHost(coreDb);
  const dispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage,
    sessionAuthority: authority,
    fileAdmission: new FileStorageAdmission(root, () => 0n),
  });
  const connected = Promise.withResolvers<object>();
  const server = createHttp2Server((request, response) => {
    connected.resolve(readNanoHostPhysicalConnectionContext(request)!);
    response.writeHead(204).end();
  });
  const abort = new AbortController();
  let client: ReturnType<typeof connectHttp2> | undefined;
  let capture: Promise<unknown> | undefined;
  try {
    const target = {
      coreDb,
      deploymentId: 'export-lifetime',
      identityId: 'export-lifetime',
      nativeStorage: nativeStorage.value,
      targetId: 'export-lifetime',
    };
    const allocated = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
      deploymentId: target.deploymentId,
      identityId: target.identityId,
      targetId: target.targetId,
      observedAt: new Date().toISOString(),
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address.');
    client = connectHttp2(`http://127.0.0.1:${address.port}`);
    client
      .request({ ':method': 'POST', ':path': '/' })
      .on('data', () => {})
      .end();
    const physical = await connected.promise;
    authority.admit({
      identityId: target.identityId,
      connectionGeneration: 1,
      physicalConnection: physical,
    });
    await dispatch.readiness!(
      physical,
      Buffer.from(
        JSON.stringify({
          physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
          ...TEST_NANOHOST_PROVIDER_READINESS,
        })
      ),
      target
    );
    const workspaceId = testEntityId('ws', 'export-lifetime-workspace');
    const userId = ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    const workspace = createTestWorkspaceDb(root, workspaceId);
    applyScopedMigrations(workspace);
    closeTestCoreDb(workspace);
    const entry = await createTestQueueEntry(coreDb, {
      workspaceId,
      threadId: testEntityId('th', 'export-lifetime-thread'),
      backendId: 'nanohost',
      queueEntryId: 'queue-export-lifetime',
      requestedAgentId: 'agent_worker',
      text: 'Admit the original export placement.',
      triggerActor: { kind: 'user', id: userId },
      turnId: testEntityId('tu', 'export-lifetime-turn'),
    });
    const attempt = createSchedulerExecutionAttempt(coreDb, {
      entry,
      preparationInput: { admission: entry },
    });
    const now = new Date().toISOString();
    const storageRef = testEntityId('wst', 'export-lifetime-volume');
    const layout = {
      family: 'openkit-worker',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'amd64' as const, os: 'linux' as const },
      targets: [{ target: '/workspace' }],
    };
    const facts = {
      kind: 'create-and-reserve' as const,
      agentSessionId: testEntityId('as', 'export-lifetime-session'),
      deploymentId: target.deploymentId,
      expectedRevision: 1,
      runtimeTargetId: target.targetId,
      storageRef,
      workspaceId,
      threadId: entry.threadId,
      responsibleUserId: userId,
      purpose: 'work' as const,
      now,
      layout,
    };
    const reservedStorage = projectWorkerStorageReservation(
      { storageRef, workspaceId, attachmentGeneration: 0, targets: [] },
      layout
    ).storage;
    const createInput = {
      backendSessionId: 'backend-lifetime',
      credentialBindings: [],
      environment: {},
      imageDigest: `sha256:${'c'.repeat(64)}`,
      leaseId: attempt.attemptId,
      packageSnapshotId: 'package-lifetime',
      policyIntent: { additionalFilesystemGrants: [], additionalNetworkEndpoints: [] },
      storage: reservedStorage,
    };
    const contributor = prepareWorkerStorageContributor(
      { storageRef, workspaceId, contributors: [] },
      { ...facts, authorizeContributor: () => true },
      now,
      1
    );
    const reservation = {
      ...facts,
      authorizedContributorRefs: [contributor.contributorRef],
      placement: {
        target: {
          identityId: target.identityId,
          deploymentId: target.deploymentId,
          connectionGeneration: allocated.connectionGeneration,
          originHostEpochId: TEST_NANOHOST_PHYSICAL_EPOCH,
        },
        createAttemptId: attempt.attemptId,
        createOperationId: 'a'.repeat(64),
        createPayloadDigest: `sha256:${createHash('sha256').update(stableNanoHostEffectJson(createInput)).digest('hex')}`,
        ...TEST_NANOHOST_PROVIDER_READINESS,
        createDeadline: '2099-01-01T00:00:00.000Z',
        providerRequestUuid: null,
        projection: {
          sandboxBindingRef: 'export-lifetime-sandbox-binding',
          sandboxIntegrationBindingRef: 'export-lifetime-integration-binding',
          sandboxCompatibilityKey: `sha256:${'d'.repeat(64)}`,
          imageDigest: `sha256:${'c'.repeat(64)}`,
          environmentClass: 'shared-worker',
          maxOpenSessions: 64,
          maxHarnesses: 8,
          maxActiveTurns: 1,
        },
      },
    };
    const owner = {
      attemptId: attempt.attemptId,
      verifyBeforePost: () =>
        requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase === 'open',
    };
    await nativeStorage.value.owner.writeStorageReservation(reservation, owner);
    const readPlacement = nativeStorage.value.owner.read((sqlite) =>
      getWorkerStoragePlacement({ sqlite }, { createAttemptId: attempt.attemptId })
    );
    if (readPlacement.state !== 'ready' || !readPlacement.value)
      throw new Error('Export placement was not reserved.');
    await nativeStorage.value.owner.writeStorageAttachment(
      {
        kind: 'bind-placement-native-id',
        original: readPlacement.value,
        providerNativeId: 'native-id',
      },
      owner
    );
    const boundPlacement = nativeStorage.value.owner.read((sqlite) =>
      getWorkerStoragePlacement({ sqlite }, { createAttemptId: attempt.attemptId })
    );
    if (boundPlacement.state !== 'ready' || !boundPlacement.value)
      throw new Error('Export placement native identity was not bound.');
    const bytes = Buffer.from([0, 255, 128, 13, 10, 42]);
    const requestId = 'b'.repeat(64);
    const input = {
      purpose: 'artifact-submission',
      submissionRequestId: 'export-lifetime',
      turnId: 'tu_00000000-0000-7000-8000-000000000001',
      agentSessionId: 'as_00000000-0000-7000-8000-000000000001',
      packageSnapshotId: 'package-lifetime',
      leaseId: 'lease-lifetime',
      backendSessionId: 'backend-lifetime',
      sandboxId: boundPlacement.value.providerAddress,
      maxByteLength: bytes.length,
      presence: 'optional',
      slot: 'turn-output',
      relativePath: 'result.bin',
    };
    capture = dispatch.effect({ kind: 'file.export', requestId, input, signal: abort.signal });
    void capture.catch(() => undefined);
    expect(await dispatch.poll(physical, 'file.export')).toEqual({ ...input, requestId });
    await dispatch.fileExportResult(
      physical,
      new Request('http://local/file.export/result', {
        method: 'POST',
        body: bytes,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.length),
          'x-openkit-request-id': requestId,
          'x-openkit-slot': input.slot,
          'x-openkit-relative-path': input.relativePath,
          'x-openkit-byte-length': String(bytes.length),
          'x-openkit-sha256': `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        },
      })
    );
    const result = (await capture) as { stagingPath: string; byteLength: number };
    expect(result.byteLength).toBe(bytes.length);
    expect(await readFile(result.stagingPath)).toEqual(bytes);
    const directory = dirname(result.stagingPath);
    const sibling = join(dirname(directory), 'unselected-sibling.bin');
    const siblingBytes = Buffer.from('Unselected sibling bytes.');
    await writeFile(sibling, siblingBytes, { flag: 'wx' });

    // Storage temporary-root hygiene leaves cleanup with the caller, without claiming success.
    // Owners: File Storage And Knowledge Packages, Control-Store Integration; TEST-002 parity.
    const failure = Object.assign(new Error('Selected private export removal failed.'), {
      code: 'EIO',
    });
    const remove = fsPromises.rm;
    let attempts = 0;
    // Update native ESM bindings too, so the same fault reaches an external Storage package.
    const injected = vi.spyOn(fsPromises, 'rm').mockImplementation(async (...args) => {
      if (String(args[0]) === directory) {
        attempts += 1;
        throw failure;
      }
      return remove(...args);
    });
    syncBuiltinESMExports();
    try {
      await expect(removeNanoHostStagedExport(result.stagingPath)).rejects.toBe(failure);
      expect(attempts).toBe(1);
      expect(await readFile(result.stagingPath)).toEqual(bytes);
      expect(await readFile(sibling)).toEqual(siblingBytes);
    } finally {
      injected.mockRestore();
      syncBuiltinESMExports();
    }
    await expect(removeNanoHostStagedExport(result.stagingPath)).resolves.toBeUndefined();
    await expect(lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(removeNanoHostStagedExport(result.stagingPath)).resolves.toBeUndefined();
    expect(await readFile(sibling)).toEqual(siblingBytes);
  } finally {
    abort.abort();
    await capture?.catch(() => undefined);
    client?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await disposeTestStore(root, coreDb);
  }
});
