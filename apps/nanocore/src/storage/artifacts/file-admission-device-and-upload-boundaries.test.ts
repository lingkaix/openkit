import { createHash, randomUUID } from 'node:crypto';
import fs, { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commitArtifactVersionCommand, importArtifactFile } from '../../artifact-file-commands.js';
import { CONVERSATION_FILE_MEDIA_TYPE } from '../../conversation-file-body.js';
import { OperationError } from '../../operation-error.js';
import { createApp } from '../../test-support/app.js';
import { confirmContextDefaultsForApp } from '../../test-support/context-defaults.js';
import { DEMO_WORKSPACE_ID, retainSharedAssistantTurn } from '../../test-support/demo-store.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../../test-support/local-user.js';
import { asPiAiGatewayClientDouble } from '../../test-support/pi-ai-gateway-client-double.js';
import { createTestServerWorkDemoStore } from '../../test-support/server-work-store.js';
import { createTestStore, shutdownTestStoreWorker } from '../../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../../test-support/workspace-membership.js';
import { getControlStoreWorkerClient } from '../control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../db.js';
import { applyMigrations, applyScopedMigrations } from '../migrate.js';
import {
  FileAdmissionError,
  FileStorageAdmission,
  type FileWriteCapacity,
} from './file-admission.js';
import { stageArtifactPayload } from './file-payload.js';

function stagingParentFor(workspaceRoot: string): string {
  return join(dirname(workspaceRoot), '.staging');
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });
  return { promise, release };
}

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function bytesOf(stagingBytes: bigint): FileWriteCapacity {
  return {
    stagingBytes,
    extractionBytes: 0n,
    derivativeBytes: 0n,
    publicationBytes: 0n,
  };
}

function encodeConversationFrame(metadataValue: unknown, payloads: readonly Uint8Array[]): Buffer {
  const header = Buffer.from(JSON.stringify(metadataValue), 'utf8');
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(header.byteLength, 0);
  return Buffer.concat([length, header, ...payloads]);
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  await shutdownTestStoreWorker();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Counts synchronous statSync/statfsSync admission probes invoked from file-admission.ts on the upload path (excluding separate DB worker client integration). */
function spyUploadAdmissionSyncProbes(): () => number {
  let count = 0;
  const realStatSync = fs.statSync;
  const realStatfsSync = fs.statfsSync;
  const checkStack = () => {
    const stack = new Error().stack ?? '';
    if (stack.includes('file-admission.ts') && !stack.includes('control-store-worker-client.ts')) {
      count += 1;
    }
  };
  vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
    checkStack();
    return realStatSync(...args);
  }) as typeof fs.statSync);
  vi.spyOn(fs, 'statfsSync').mockImplementation(((...args: Parameters<typeof fs.statfsSync>) => {
    checkStack();
    return realStatfsSync(...args);
  }) as typeof fs.statfsSync);
  syncBuiltinESMExports();
  return () => count;
}

describe('A-STO-16 device boundaries, mount changes, and async upload chains', () => {
  it('allows a legitimate new same-device child beneath a prospective path', async () => {
    const root = tempRoot('mt06-new-child-');
    const child = join(root, 'workspaces', 'ws-1', 'artifacts');
    const admission = new FileStorageAdmission(
      child,
      () => 0n,
      () => 1_000n
    );

    const reservation = await admission.reserveAsync(bytesOf(100n));
    mkdirSync(child, { recursive: true });
    await expect(reservation.assertAvailableAsync()).resolves.toBeUndefined();
    await expect(reservation.assertReceivingDevice?.(child)).resolves.toBeUndefined();
    reservation.release();
  });

  it('refuses a mount/device change during async sampling or before staging writes any bytes', async () => {
    const root = tempRoot('mt06-mount-change-');
    const workspaceRoot = join(root, 'workspaces', 'ws-1');
    mkdirSync(workspaceRoot, { recursive: true });
    const stagingParent = stagingParentFor(workspaceRoot);
    const resolvedStaging = resolve(stagingParent);
    const realStat = fsPromises.stat;

    // 1. Mount change between initial device resolution and post-statfs recheck.
    let statCalls = 0;
    const sampleEntered = gate();
    const resumeSample = gate();
    const mountSpy = vi.spyOn(fsPromises, 'stat').mockImplementation(async (target, options) => {
      const info = await realStat(target, options as { bigint: true });
      const resolved = resolve(String(target));
      if (resolved === resolvedStaging || resolved === resolve(join(root, 'workspaces'))) {
        statCalls += 1;
        return { ...info, dev: statCalls === 1 ? 1001n : 2002n };
      }
      return info;
    });
    syncBuiltinESMExports();

    const changingAdmission = new FileStorageAdmission(
      stagingParent,
      () => 0n,
      async () => {
        sampleEntered.release();
        await resumeSample.promise;
        return 100_000n;
      }
    );
    const pending = changingAdmission.reserveAsync(bytesOf(100n));
    await sampleEntered.promise;
    resumeSample.release();
    await expect(pending).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });

    mountSpy.mockRestore();
    syncBuiltinESMExports();

    // 2. Mount change after reserveAsync and before stageArtifactPayload creates or writes bytes.
    let currentDev = 1001n;
    vi.spyOn(fsPromises, 'stat').mockImplementation(async (target, options) => {
      const info = await realStat(target, options as { bigint: true });
      return { ...info, dev: currentDev };
    });
    syncBuiltinESMExports();

    const admission = new FileStorageAdmission(
      stagingParent,
      () => 0n,
      () => 100_000n
    );
    const reservation = await admission.reserveAsync(bytesOf(100n));
    currentDev = 2002n;

    const bytes = Buffer.from('never written');
    await expect(
      stageArtifactPayload({
        workspaceRoot,
        stagingParent,
        source: Readable.from([bytes]),
        expectedByteLength: bytes.length,
        expectedDigest: sha256(bytes),
        reservation,
      })
    ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });
    expect(fs.existsSync(stagingParent)).toBe(false);
    reservation.release();
  });

  it('refuses importArtifactFile before staging when staging and publication are on different devices, and succeeds with zero sync probes when on the same device', async () => {
    const dataRoot = tempRoot('mt06-import-device-');
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Import Device Test');
    const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
    applyScopedMigrations(workspaceDb);
    cleanups.push(() => workspaceDb.sqlite.close());

    const workspaceRoot = join(dataRoot, 'workspaces', workspace.id);
    const stagingParent = stagingParentFor(workspaceRoot);
    const publicationRoot = join(workspaceRoot, 'artifacts');
    mkdirSync(stagingParent, { recursive: true });
    mkdirSync(publicationRoot, { recursive: true });

    const admission = new FileStorageAdmission(dataRoot, () => 0n);
    getControlStoreWorkerClient().setFileStorageAdmission(dataRoot, admission);

    const realStat = fsPromises.stat;
    let differentDevices = true;
    vi.spyOn(fsPromises, 'stat').mockImplementation(async (target, options) => {
      const info = await realStat(target, options as { bigint: true });
      const resolved = resolve(String(target));
      if (differentDevices && resolved.startsWith(resolve(publicationRoot))) {
        return { ...info, dev: (info.dev as bigint) + 77n };
      }
      return info;
    });
    const syncProbes = spyUploadAdmissionSyncProbes();

    const bytes = Buffer.from('artifact payload bytes');
    const actorRef = { kind: 'user' as const, id: allocateEntityId('usr') };

    await expect(
      importArtifactFile({
        store,
        workspaceDb,
        inflightCommands: new WeakMap(),
        admission,
        metadata: {
          workspaceId: workspace.id,
          requestId: randomUUID(),
          title: 'Cross-device import',
          mediaType: 'application/octet-stream',
          contentDigest: sha256(bytes),
          byteLength: bytes.length,
        },
        context: { actorRef },
        source: Readable.from([bytes]),
        assertAuthorized: () => {},
      })
    ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });

    // Zero staging effects and zero published Artifacts.
    expect(readdirSync(stagingParent)).toEqual([]);
    expect(store.listArtifacts(workspace.id)).toEqual([]);

    // Same device succeeds with zero synchronous Main admission probes through publication.
    differentDevices = false;
    const created = await importArtifactFile({
      store,
      workspaceDb,
      inflightCommands: new WeakMap(),
      admission,
      metadata: {
        workspaceId: workspace.id,
        requestId: randomUUID(),
        title: 'Same-device import',
        mediaType: 'application/octet-stream',
        contentDigest: sha256(bytes),
        byteLength: bytes.length,
      },
      context: { actorRef },
      source: Readable.from([bytes]),
      assertAuthorized: () => {},
    });
    expect(created.artifactVersion).toBe(1);
    expect(syncProbes()).toBe(0);
    expect(readdirSync(stagingParent)).toEqual([]);
  });

  it('delays final capacity recheck in importArtifactFile and revokes authority before resuming, producing zero publication', async () => {
    const dataRoot = tempRoot('mt06-import-revoke-');
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Import Revoke Test');
    const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
    applyScopedMigrations(workspaceDb);
    cleanups.push(() => workspaceDb.sqlite.close());

    const enteredFinalCheck = gate();
    const resumeFinalCheck = gate();
    let sampleCount = 0;
    const admission = new FileStorageAdmission(
      dataRoot,
      () => 0n,
      async () => {
        sampleCount += 1;
        // Call 1: reserveTargetsAsync; Call 2: stageArtifactPayload pre-check; Call 3: stagePrivateFile post-sync check; Call 4: importArtifactFile final pre-publish check.
        if (sampleCount === 4) {
          enteredFinalCheck.release();
          await resumeFinalCheck.promise;
        }
        return 10_000_000n;
      }
    );

    let authorized = true;
    const bytes = Buffer.from('revoke during final check');
    const actorRef = { kind: 'user' as const, id: allocateEntityId('usr') };
    const work = importArtifactFile({
      store,
      workspaceDb,
      inflightCommands: new WeakMap(),
      admission,
      metadata: {
        workspaceId: workspace.id,
        requestId: randomUUID(),
        title: 'Revoked import',
        mediaType: 'application/octet-stream',
        contentDigest: sha256(bytes),
        byteLength: bytes.length,
      },
      context: { actorRef },
      source: Readable.from([bytes]),
      assertAuthorized: () => {
        if (!authorized) throw new OperationError('workspace_access_denied', 'Revoked.', 403);
      },
    });

    await enteredFinalCheck.promise;
    authorized = false;
    resumeFinalCheck.release();

    await expect(work).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
    expect(store.listArtifacts(workspace.id)).toEqual([]);
    expect(readdirSync(stagingParentFor(join(dataRoot, 'workspaces', workspace.id)))).toEqual([]);
  });

  it('funds both sides of commitArtifactVersionCommand supported copy across devices and refuses before staging when destination device lacks space', async () => {
    const dataRoot = tempRoot('mt06-version-copy-devices-');
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Version Copy Test');
    const thread = await store.createThread(workspace.id, 'Version thread');
    const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
    applyScopedMigrations(workspaceDb);
    cleanups.push(() => workspaceDb.sqlite.close());

    const workspaceRoot = join(dataRoot, 'workspaces', workspace.id);
    const stagingParent = stagingParentFor(workspaceRoot);
    const requestStageParent = join(workspaceRoot, 'runtime', 'artifact-requests');
    const publicationRoot = join(workspaceRoot, 'artifacts');
    mkdirSync(stagingParent, { recursive: true });
    mkdirSync(requestStageParent, { recursive: true });
    mkdirSync(publicationRoot, { recursive: true });

    const actorRef = { kind: 'user' as const, id: allocateEntityId('usr') };
    const v1Bytes = Buffer.from('version-1-bytes');
    const admission = new FileStorageAdmission(dataRoot, () => 0n);
    getControlStoreWorkerClient().setFileStorageAdmission(dataRoot, admission);

    const v1 = await importArtifactFile({
      store,
      workspaceDb,
      inflightCommands: new WeakMap(),
      admission,
      metadata: {
        workspaceId: workspace.id,
        requestId: randomUUID(),
        title: 'Versioned file',
        mediaType: 'application/octet-stream',
        contentDigest: sha256(v1Bytes),
        byteLength: v1Bytes.length,
      },
      context: { actorRef },
      source: Readable.from([v1Bytes]),
      assertAuthorized: () => {},
    });

    // Simulate stagingParent on its real device and workspaceRoot (requestStageParent + publicationRoot) on a separate mounted device for capacity admission (while keeping real stat/fstat consistent inside copyVerifiedFile on single-mount CI hosts).
    const realStat = fsPromises.stat;
    const realStatfs = fsPromises.statfs;
    const resolvedStaging = resolve(stagingParent);
    const stagingDev = (await realStat(stagingParent, { bigint: true })).dev;
    const destinationDev = stagingDev + 1001n;
    let dev2Free = 100n; // Too small for destination copy + publication overhead!

    let destinationDevHits = 0;
    vi.spyOn(fsPromises, 'stat').mockImplementation(async (target, options) => {
      const stack = new Error().stack ?? '';
      const info = await realStat(target, options as { bigint: true });
      const resolved = resolve(String(target));
      if (stack.includes('file-admission.ts') && !resolved.startsWith(resolvedStaging)) {
        destinationDevHits += 1;
        return { ...info, dev: destinationDev };
      }
      return info;
    });
    vi.spyOn(fsPromises, 'statfs').mockImplementation(async (target, options) => {
      const info = await realStatfs(target, options as { bigint: true });
      const resolved = resolve(String(target));
      if (resolved.startsWith(resolvedStaging)) {
        return { ...info, bsize: 1n, bavail: 10_000_000n };
      }
      return { ...info, bsize: 1n, bavail: dev2Free };
    });
    syncBuiltinESMExports();
    const syncProbes = spyUploadAdmissionSyncProbes();

    const v2Bytes = Buffer.from('version-2-copied-bytes');
    // Destination device lacks space -> refuses BEFORE staging any bytes on dev1.
    await expect(
      commitArtifactVersionCommand({
        store,
        workspaceDb,
        inflightCommands: new WeakMap(),
        command: 'artifact.version-file-commit',
        context: { actorRef },
        assertAuthorized: () => {},
        metadata: {
          workspaceId: workspace.id,
          artifactId: v1.artifactId,
          threadId: thread.id,
          requestId: randomUUID(),
          expectedArtifactVersion: 1,
          title: 'Versioned file v2',
          summary: null,
          mediaType: 'application/octet-stream',
          contentDigest: sha256(v2Bytes),
          byteLength: v2Bytes.length,
        },
        file: { source: Readable.from([v2Bytes]), admission },
      })
    ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });
    expect(readdirSync(stagingParent)).toEqual([]);
    expect(store.getArtifact(workspace.id, v1.artifactId).version).toBe(1);

    // Give destination device sufficient capacity -> cross-device copy succeeds with zero sync Main probes.
    dev2Free = 10_000_000n;
    const committed = await commitArtifactVersionCommand({
      store,
      workspaceDb,
      inflightCommands: new WeakMap(),
      command: 'artifact.version-file-commit',
      context: { actorRef },
      assertAuthorized: () => {},
      metadata: {
        workspaceId: workspace.id,
        artifactId: v1.artifactId,
        threadId: thread.id,
        requestId: randomUUID(),
        expectedArtifactVersion: 1,
        title: 'Versioned file v2',
        summary: null,
        mediaType: 'application/octet-stream',
        contentDigest: sha256(v2Bytes),
        byteLength: v2Bytes.length,
      },
      file: { source: Readable.from([v2Bytes]), admission },
    });
    expect(committed.artifact.version).toBe(2);
    expect(destinationDevHits).toBeGreaterThan(0);
    expect(syncProbes()).toBe(0);
    expect(readdirSync(stagingParent)).toEqual([]);
  });

  it('refuses commitArtifactVersionCommand before staging when requestStageParent and publicationRoot are on different devices, and blocks publication if authority is revoked during delayed final check', async () => {
    const dataRoot = tempRoot('mt06-version-revoke-');
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Version Revoke Test');
    const thread = await store.createThread(workspace.id, 'Version thread');
    const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
    applyScopedMigrations(workspaceDb);
    cleanups.push(() => workspaceDb.sqlite.close());

    const workspaceRoot = join(dataRoot, 'workspaces', workspace.id);
    const stagingParent = stagingParentFor(workspaceRoot);
    const publicationRoot = join(workspaceRoot, 'artifacts');
    mkdirSync(stagingParent, { recursive: true });
    mkdirSync(publicationRoot, { recursive: true });

    const actorRef = { kind: 'user' as const, id: allocateEntityId('usr') };
    const v1Bytes = Buffer.from('v1-base');
    const admission = new FileStorageAdmission(dataRoot, () => 0n);
    getControlStoreWorkerClient().setFileStorageAdmission(dataRoot, admission);

    const v1 = await importArtifactFile({
      store,
      workspaceDb,
      inflightCommands: new WeakMap(),
      admission,
      metadata: {
        workspaceId: workspace.id,
        requestId: randomUUID(),
        title: 'Version revoke file',
        mediaType: 'application/octet-stream',
        contentDigest: sha256(v1Bytes),
        byteLength: v1Bytes.length,
      },
      context: { actorRef },
      source: Readable.from([v1Bytes]),
      assertAuthorized: () => {},
    });

    // 1. Different device between runtime/artifact-requests and artifacts refuses BEFORE staging.
    const realStat = fsPromises.stat;
    const resolvedPub = resolve(publicationRoot);
    const statSpy = vi.spyOn(fsPromises, 'stat').mockImplementation(async (target, options) => {
      const stack = new Error().stack ?? '';
      const info = await realStat(target, options as { bigint: true });
      if (stack.includes('file-admission.ts') && resolve(String(target)).startsWith(resolvedPub)) {
        return { ...info, dev: (info.dev as bigint) + 555n };
      }
      return info;
    });
    syncBuiltinESMExports();

    const v2Bytes = Buffer.from('v2-blocked');
    await expect(
      commitArtifactVersionCommand({
        store,
        workspaceDb,
        inflightCommands: new WeakMap(),
        command: 'artifact.version-file-commit',
        context: { actorRef },
        assertAuthorized: () => {},
        metadata: {
          workspaceId: workspace.id,
          artifactId: v1.artifactId,
          threadId: thread.id,
          requestId: randomUUID(),
          expectedArtifactVersion: 1,
          title: 'Version v2',
          summary: null,
          mediaType: 'application/octet-stream',
          contentDigest: sha256(v2Bytes),
          byteLength: v2Bytes.length,
        },
        file: { source: Readable.from([v2Bytes]), admission },
      })
    ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });
    expect(readdirSync(stagingParent)).toEqual([]);
    expect(store.getArtifact(workspace.id, v1.artifactId).version).toBe(1);

    statSpy.mockRestore();
    syncBuiltinESMExports();

    // 2. Delay stageAndAccept's final assertAvailableAsync at a barrier and revoke authority before resuming.
    const enteredStageFinal = gate();
    const resumeStageFinal = gate();
    const realStatfs = fsPromises.statfs;
    let statfsCalls = 0;
    vi.spyOn(fsPromises, 'statfs').mockImplementation(async (target, options) => {
      statfsCalls += 1;
      // Calls: 1 reserveBatchAsync, 2 stageArtifactPayload pre-check, 3 stagePrivateFile post-sync,
      // 4 stagingReservation.assertAvailableAsync, 5 publicationReservation.assertAvailableAsync,
      // 6 stageAndAccept final assertAvailableAsync right before beforeCommit() + accept()!
      if (statfsCalls === 6) {
        enteredStageFinal.release();
        await resumeStageFinal.promise;
      }
      return realStatfs(target, options as { bigint: true });
    });
    syncBuiltinESMExports();

    let authorized = true;
    const work = commitArtifactVersionCommand({
      store,
      workspaceDb,
      inflightCommands: new WeakMap(),
      command: 'artifact.version-file-commit',
      context: { actorRef },
      assertAuthorized: () => {
        if (!authorized) throw new OperationError('workspace_access_denied', 'Revoked.', 403);
      },
      metadata: {
        workspaceId: workspace.id,
        artifactId: v1.artifactId,
        threadId: thread.id,
        requestId: randomUUID(),
        expectedArtifactVersion: 1,
        title: 'Version v2 revoked',
        summary: null,
        mediaType: 'application/octet-stream',
        contentDigest: sha256(v2Bytes),
        byteLength: v2Bytes.length,
      },
      file: { source: Readable.from([v2Bytes]), admission },
    });

    await enteredStageFinal.promise;
    authorized = false;
    resumeStageFinal.release();

    await expect(work).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
    expect(store.getArtifact(workspace.id, v1.artifactId).version).toBe(1);
    expect(readdirSync(stagingParent)).toEqual([]);
  });

  it('refuses conversation file upload on different devices before staging, runs with zero sync Main probes on same device, and blocks publication if authority is revoked during delayed final check', async () => {
    const dataRoot = tempRoot('mt06-conv-upload-');
    const coreDb = openCoreDb(dataRoot);
    cleanups.push(() => coreDb.sqlite.close());
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createTestServerWorkDemoStore(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: LOCAL_USER_ID, workspaceId });
    const thread = await store.createThread(workspaceId, 'Chat', undefined, 'conversation', {
      visibility: 'workspace',
    });
    await retainSharedAssistantTurn(store, workspaceId, thread.id, LOCAL_USER_ID);
    const turnsBefore = store.listThreadTurns(workspaceId, thread.id).length;

    const enteredDelay = gate();
    const resumeDelay = gate();
    let delayTargetSample = false;
    let sampleCalls = 0;
    const realStatfs = fsPromises.statfs;
    vi.spyOn(fsPromises, 'statfs').mockImplementation(async (target, options) => {
      sampleCalls += 1;
      if (delayTargetSample && sampleCalls === 4) {
        enteredDelay.release();
        await resumeDelay.promise;
      }
      return realStatfs(target, options as { bigint: true });
    });
    syncBuiltinESMExports();

    const admission = new FileStorageAdmission(dataRoot, () => 0n);

    const provider = {
      createResponses: vi.fn(async () => ({
        id: 'bounded-answer',
        object: 'response',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Acknowledged.' }],
          },
        ],
      })),
    };
    const app = createApp(
      await confirmContextDefaultsForApp({
        coreDb,
        dataRoot,
        store,
        fileAdmission: admission,
        llmPiAiClient: asPiAiGatewayClientDouble(provider as Record<string, unknown>),
      })
    );

    const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);
    const stagingParent = stagingParentFor(workspaceRoot);
    const turnsRoot = join(workspaceRoot, 'threads', thread.id, 'turns');
    mkdirSync(stagingParent, { recursive: true });
    mkdirSync(turnsRoot, { recursive: true });

    const bytes = new Uint8Array([1, 2, 3, 4]);
    const fileInput = {
      name: 'note.bin',
      mediaType: 'application/octet-stream',
      sizeBytes: bytes.byteLength,
      contentDigest: sha256(bytes),
    };
    const makeBody = (requestId: string) =>
      encodeConversationFrame(
        {
          workspaceId,
          threadId: thread.id,
          requestId,
          input: 'Check attached bytes.',
          targetRef: 'internal-role:assistant',
          artifactRefs: [],
          fileInputs: [fileInput],
        },
        [bytes]
      );

    // 1. Different device between stagingParent and publicationRoot refuses before staging.
    const realStat = fsPromises.stat;
    let differentDevices = true;
    vi.spyOn(fsPromises, 'stat').mockImplementation(async (target, options) => {
      const info = await realStat(target, options as { bigint: true });
      const resolved = resolve(String(target));
      if (differentDevices && resolved.startsWith(resolve(turnsRoot))) {
        return { ...info, dev: (info.dev as bigint) + 88n };
      }
      return info;
    });
    const syncProbes = spyUploadAdmissionSyncProbes();

    const diffRequestId = randomUUID();
    const diffResp = await app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': diffRequestId,
      },
      body: makeBody(diffRequestId),
    });
    expect(diffResp.status).toBe(507);
    expect((await diffResp.json()).code).toBe('storage_capacity_unavailable');
    expect(readdirSync(stagingParent)).toEqual([]);
    expect(store.listThreadTurns(workspaceId, thread.id)).toHaveLength(turnsBefore);

    // 2. Same device: delay final capacity recheck and abort before resuming -> zero publication!
    differentDevices = false;
    sampleCalls = 0;
    delayTargetSample = true;
    const abortController = new AbortController();
    const abortRequestId = randomUUID();
    const abortedWork = app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': abortRequestId,
      },
      body: makeBody(abortRequestId),
      signal: abortController.signal,
    });
    await enteredDelay.promise;
    abortController.abort();
    resumeDelay.release();
    const abortedResp = await abortedWork;
    expect(abortedResp.status).toBe(499);
    expect(store.listThreadTurns(workspaceId, thread.id)).toHaveLength(turnsBefore);
    expect(readdirSync(stagingParent)).toEqual([]);

    // 3. Same device healthy path: succeeds with zero synchronous Main admission probes through publication.
    delayTargetSample = false;
    const okRequestId = randomUUID();
    const okResp = await app.request('/api/app/operations/conversation.submit', {
      method: 'POST',
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': okRequestId,
      },
      body: makeBody(okRequestId),
    });
    expect(okResp.status, await okResp.clone().text()).toBe(200);
    expect(syncProbes()).toBe(0);
    expect(readdirSync(stagingParent)).toEqual([]);
  });

  it('cleans up private staging inside the cleanup boundary when stagePrivateFile awaited assertAvailableAsync fails', async () => {
    const root = tempRoot('mt06-stage-cleanup-');
    const workspaceRoot = join(root, 'workspaces', 'ws-1');
    mkdirSync(workspaceRoot, { recursive: true });
    const stagingParent = stagingParentFor(workspaceRoot);
    let checks = 0;
    const bytes = Buffer.from('cleanup on post-sync capacity refusal');

    const admission = new FileStorageAdmission(
      stagingParent,
      () => 0n,
      () => 10_000n
    );
    const reservation = await admission.reserveAsync(bytesOf(BigInt(bytes.length)));
    const failingReservation = {
      ...reservation,
      assertAvailableAsync: async () => {
        checks += 1;
        // Call 1 is pre-staging in stageArtifactPayload; Call 2 is post-sync inside stagePrivateFile!
        if (checks === 2) {
          throw new FileAdmissionError('storage_capacity_unavailable');
        }
        await reservation.assertAvailableAsync();
      },
    };

    await expect(
      stageArtifactPayload({
        workspaceRoot,
        stagingParent,
        source: Readable.from([bytes]),
        expectedByteLength: bytes.length,
        expectedDigest: sha256(bytes),
        reservation: failingReservation,
      })
    ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });

    expect(checks).toBe(2);
    expect(readdirSync(stagingParent)).toEqual([]);
    reservation.release();
  });

  it('refuses version publication when existing artifacts/<id>/versions or artifacts/<id> is on a different device before staging or before acceptance (A1)', async () => {
    const dataRoot = tempRoot('mt06-version-nested-mount-');
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Nested Mount Test');
    const thread = await store.createThread(workspace.id, 'Nested mount thread');
    const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
    applyScopedMigrations(workspaceDb);
    cleanups.push(() => workspaceDb.sqlite.close());

    const workspaceRoot = join(dataRoot, 'workspaces', workspace.id);
    const stagingParent = stagingParentFor(workspaceRoot);
    const publicationRoot = join(workspaceRoot, 'artifacts');
    mkdirSync(stagingParent, { recursive: true });
    mkdirSync(publicationRoot, { recursive: true });

    const actorRef = { kind: 'user' as const, id: allocateEntityId('usr') };
    const v1Bytes = Buffer.from('v1-base');
    const admission = new FileStorageAdmission(dataRoot, () => 0n);
    getControlStoreWorkerClient().setFileStorageAdmission(dataRoot, admission);

    const v1 = await importArtifactFile({
      store,
      workspaceDb,
      inflightCommands: new WeakMap(),
      admission,
      metadata: {
        workspaceId: workspace.id,
        requestId: randomUUID(),
        title: 'Nested mount artifact',
        mediaType: 'application/octet-stream',
        contentDigest: sha256(v1Bytes),
        byteLength: v1Bytes.length,
      },
      context: { actorRef },
      source: Readable.from([v1Bytes]),
      assertAuthorized: () => {},
    });

    const artifactDir = resolve(publicationRoot, v1.artifactId);
    const versionsDir = resolve(artifactDir, 'versions');
    expect(fs.statSync(versionsDir).isDirectory()).toBe(true);

    // 1. Existing artifacts/<id>/versions on a different device refuses BEFORE consuming the stream.
    const realStat = fsPromises.stat;
    let remountPrefix: string | undefined = versionsDir;
    let remountDelta = 555n;
    vi.spyOn(fsPromises, 'stat').mockImplementation(async (target, options) => {
      const stack = new Error().stack ?? '';
      const info = await realStat(target, options as { bigint: true });
      const resolved = resolve(String(target));
      if (
        remountPrefix &&
        stack.includes('file-admission.ts') &&
        (resolved === remountPrefix || resolved.startsWith(`${remountPrefix}/`))
      ) {
        return { ...info, dev: (info.dev as bigint) + remountDelta };
      }
      return info;
    });
    syncBuiltinESMExports();

    const v2Bytes = Buffer.from('v2-blocked');
    let consumedVersions = false;
    await expect(
      commitArtifactVersionCommand({
        store,
        workspaceDb,
        inflightCommands: new WeakMap(),
        command: 'artifact.version-file-commit',
        context: { actorRef },
        assertAuthorized: () => {},
        metadata: {
          workspaceId: workspace.id,
          artifactId: v1.artifactId,
          threadId: thread.id,
          requestId: randomUUID(),
          expectedArtifactVersion: 1,
          title: 'Version v2 blocked on versions mount',
          summary: null,
          mediaType: 'application/octet-stream',
          contentDigest: sha256(v2Bytes),
          byteLength: v2Bytes.length,
        },
        file: {
          source: Readable.from(
            (async function* () {
              consumedVersions = true;
              yield v2Bytes;
            })()
          ),
          admission,
        },
      })
    ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });
    expect(consumedVersions).toBe(false);

    // 2. Existing artifacts/<id> on a different device also refuses BEFORE consuming the stream.
    remountPrefix = artifactDir;
    remountDelta = 556n;
    let consumedArtifactDir = false;
    await expect(
      commitArtifactVersionCommand({
        store,
        workspaceDb,
        inflightCommands: new WeakMap(),
        command: 'artifact.version-file-commit',
        context: { actorRef },
        assertAuthorized: () => {},
        metadata: {
          workspaceId: workspace.id,
          artifactId: v1.artifactId,
          threadId: thread.id,
          requestId: randomUUID(),
          expectedArtifactVersion: 1,
          title: 'Version v2 blocked on artifact mount',
          summary: null,
          mediaType: 'application/octet-stream',
          contentDigest: sha256(v2Bytes),
          byteLength: v2Bytes.length,
        },
        file: {
          source: Readable.from(
            (async function* () {
              consumedArtifactDir = true;
              yield v2Bytes;
            })()
          ),
          admission,
        },
      })
    ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });
    expect(consumedArtifactDir).toBe(false);

    // 3. Remount of artifacts/<id>/versions AFTER payload staging and BEFORE acceptance refuses without publishing v2.
    remountPrefix = undefined;
    await expect(
      commitArtifactVersionCommand({
        store,
        workspaceDb,
        inflightCommands: new WeakMap(),
        command: 'artifact.version-file-commit',
        context: { actorRef },
        assertAuthorized: () => {},
        metadata: {
          workspaceId: workspace.id,
          artifactId: v1.artifactId,
          threadId: thread.id,
          requestId: randomUUID(),
          expectedArtifactVersion: 1,
          title: 'Version v2 remounted after staging',
          summary: null,
          mediaType: 'application/octet-stream',
          contentDigest: sha256(v2Bytes),
          byteLength: v2Bytes.length,
        },
        file: {
          source: Readable.from(
            (async function* () {
              yield v2Bytes;
              // Flip device of artifacts/<id>/versions once payload streaming finishes, before acceptance.
              remountPrefix = versionsDir;
              remountDelta = 557n;
            })()
          ),
          admission,
        },
      })
    ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });
    expect(store.getArtifact(workspace.id, v1.artifactId).version).toBe(1);
    expect(fs.existsSync(join(versionsDir, '2'))).toBe(false);
  });

  it('bounds retained prior origin and requestId before consuming file v2, refusing insufficient budget and committing with sufficient budget (A2)', async () => {
    const dataRoot = tempRoot('mt06-version-origin-budget-');
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Origin Budget Test');
    const thread = await store.createThread(workspace.id, 'Origin budget thread');
    const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
    applyScopedMigrations(workspaceDb);
    cleanups.push(() => workspaceDb.sqlite.close());

    const workspaceRoot = join(dataRoot, 'workspaces', workspace.id);
    const stagingParent = stagingParentFor(workspaceRoot);
    const publicationRoot = join(workspaceRoot, 'artifacts');
    mkdirSync(stagingParent, { recursive: true });
    mkdirSync(publicationRoot, { recursive: true });

    const actorRef = { kind: 'user' as const, id: allocateEntityId('usr') };
    const v1Bytes = Buffer.from('v1-base');
    const admission = new FileStorageAdmission(dataRoot, () => 0n);
    getControlStoreWorkerClient().setFileStorageAdmission(dataRoot, admission);

    const v1 = await importArtifactFile({
      store,
      workspaceDb,
      inflightCommands: new WeakMap(),
      admission,
      metadata: {
        workspaceId: workspace.id,
        requestId: 'a'.repeat(100_000),
        title: 'Large origin artifact',
        mediaType: 'application/octet-stream',
        contentDigest: sha256(v1Bytes),
        byteLength: v1Bytes.length,
      },
      context: { actorRef },
      source: Readable.from([v1Bytes]),
      assertAuthorized: () => {},
    });

    const v2Bytes = Buffer.from('new');
    const insufficientAdmission = new FileStorageAdmission(
      dataRoot,
      () => 0n,
      () => 180_000n
    );
    let consumedInsufficient = false;
    await expect(
      commitArtifactVersionCommand({
        store,
        workspaceDb,
        inflightCommands: new WeakMap(),
        command: 'artifact.version-file-commit',
        context: { actorRef },
        assertAuthorized: () => {},
        metadata: {
          workspaceId: workspace.id,
          artifactId: v1.artifactId,
          threadId: thread.id,
          requestId: randomUUID(),
          expectedArtifactVersion: 1,
          title: 'Version v2 underfunded',
          summary: null,
          mediaType: 'application/octet-stream',
          contentDigest: sha256(v2Bytes),
          byteLength: v2Bytes.length,
        },
        file: {
          source: Readable.from(
            (async function* () {
              consumedInsufficient = true;
              yield v2Bytes;
            })()
          ),
          admission: insufficientAdmission,
        },
      })
    ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });
    expect(consumedInsufficient).toBe(false);
    const artifactDir = join(publicationRoot, v1.artifactId);
    expect(fs.existsSync(join(artifactDir, 'versions', '2'))).toBe(false);

    // Sufficient budget admits and commits v2 cleanly.
    const sufficientAdmission = new FileStorageAdmission(
      dataRoot,
      () => 0n,
      () => 600_000n
    );
    let consumedSufficient = false;
    const committed = await commitArtifactVersionCommand({
      store,
      workspaceDb,
      inflightCommands: new WeakMap(),
      command: 'artifact.version-file-commit',
      context: { actorRef },
      assertAuthorized: () => {},
      metadata: {
        workspaceId: workspace.id,
        artifactId: v1.artifactId,
        threadId: thread.id,
        requestId: randomUUID(),
        expectedArtifactVersion: 1,
        title: 'Version v2 funded',
        summary: null,
        mediaType: 'application/octet-stream',
        contentDigest: sha256(v2Bytes),
        byteLength: v2Bytes.length,
      },
      file: {
        source: Readable.from(
          (async function* () {
            consumedSufficient = true;
            yield v2Bytes;
          })()
        ),
        admission: sufficientAdmission,
      },
    });
    expect(consumedSufficient).toBe(true);
    expect(committed.artifact.version).toBe(2);
    const actualJsonBytes =
      fs.statSync(join(artifactDir, 'artifact.json')).size +
      fs.statSync(join(artifactDir, 'versions', '2', 'version-record.json')).size;
    expect(actualJsonBytes).toBeGreaterThan(400_000);
  });

  it('bounds both retained body copies and encoded marker bytes on inline version commit, refusing insufficient budget and committing with sufficient budget (A2)', async () => {
    const dataRoot = tempRoot('mt06-inline-version-budget-');
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Inline Budget Test');
    const thread = await store.createThread(workspace.id, 'Inline budget thread');
    const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
    applyScopedMigrations(workspaceDb);
    cleanups.push(() => workspaceDb.sqlite.close());

    const workspaceRoot = join(dataRoot, 'workspaces', workspace.id);
    const stagingParent = stagingParentFor(workspaceRoot);
    const publicationRoot = join(workspaceRoot, 'artifacts');
    mkdirSync(stagingParent, { recursive: true });
    mkdirSync(publicationRoot, { recursive: true });

    const actorRef = { kind: 'user' as const, id: allocateEntityId('usr') };
    const v1Bytes = Buffer.from('v1-base');
    const admission = new FileStorageAdmission(dataRoot, () => 0n);
    getControlStoreWorkerClient().setFileStorageAdmission(dataRoot, admission);

    const v1 = await importArtifactFile({
      store,
      workspaceDb,
      inflightCommands: new WeakMap(),
      admission,
      metadata: {
        workspaceId: workspace.id,
        requestId: randomUUID(),
        title: 'Inline budget base',
        mediaType: 'application/octet-stream',
        contentDigest: sha256(v1Bytes),
        byteLength: v1Bytes.length,
      },
      context: { actorRef },
      source: Readable.from([v1Bytes]),
      assertAuthorized: () => {},
    });

    const insufficientAdmission = new FileStorageAdmission(
      dataRoot,
      () => 0n,
      () => 180_000n
    );
    await expect(
      commitArtifactVersionCommand({
        store,
        workspaceDb,
        inflightCommands: new WeakMap(),
        command: 'artifact.version-commit',
        context: { actorRef },
        assertAuthorized: () => {},
        metadata: {
          workspaceId: workspace.id,
          artifactId: v1.artifactId,
          threadId: thread.id,
          requestId: `${randomUUID()}-中文`,
          expectedArtifactVersion: 1,
          title: 'Version v2 inline underfunded',
          summary: null,
          content: { format: 'text', body: 'a'.repeat(100_000) },
        },
        admission: insufficientAdmission,
      })
    ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });

    const artifactDir = join(publicationRoot, v1.artifactId);
    expect(fs.existsSync(join(artifactDir, 'versions', '2'))).toBe(false);
    expect(fs.existsSync(join(artifactDir, 'files', 'content.txt'))).toBe(false);

    // Sufficient budget admits and retains both versions/2/payload and files/content.txt.
    const sufficientAdmission = new FileStorageAdmission(
      dataRoot,
      () => 0n,
      () => 300_000n
    );
    const committed = await commitArtifactVersionCommand({
      store,
      workspaceDb,
      inflightCommands: new WeakMap(),
      command: 'artifact.version-commit',
      context: { actorRef },
      assertAuthorized: () => {},
      metadata: {
        workspaceId: workspace.id,
        artifactId: v1.artifactId,
        threadId: thread.id,
        requestId: `${randomUUID()}-中文`,
        expectedArtifactVersion: 1,
        title: 'Version v2 inline funded',
        summary: null,
        content: { format: 'text', body: 'a'.repeat(100_000) },
      },
      admission: sufficientAdmission,
    });
    expect(committed.artifact.version).toBe(2);
    expect(fs.statSync(join(artifactDir, 'versions', '2', 'payload')).size).toBe(100_000);
    expect(fs.statSync(join(artifactDir, 'files', 'content.txt')).size).toBe(100_000);
  });
});
