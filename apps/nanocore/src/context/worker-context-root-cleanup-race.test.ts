// openkit-test-platform: posix
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createStructuredWorkerDelegationRequest,
  serializeStructuredWorkerDelegationRequest,
} from '../internal-agents/delegation.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  createWorkerContextPackageFiles,
  writeWorkerContextPackageFiles,
} from './worker-context-package.js';

const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
const threadId = 'th_00000000-0000-7000-8000-000000000001';
const turnId = 'tu_00000000-0000-7000-8000-000000000001';
const itemId = 'it_00000000-0000-7000-8000-000000000001';

const roots: string[] = [];

function createWorkspaceRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function packageFilesFor(objective: string) {
  const workerRequestBytes = serializeStructuredWorkerDelegationRequest(
    createStructuredWorkerDelegationRequest({
      objective,
      acceptanceCriteria: ['Keep committed Context Package intact.'],
      constraints: { maxContextTokens: 4096, maxWorkerIterations: 1 },
      contextRefs: [{ kind: 'workspace', id: workspaceId }],
      escalationConditions: [],
      expectedArtifacts: [],
      resources: [],
      reviewContext: null,
      reviewPolicy: {
        required: false,
        reviewers: ['human'],
        instructions: 'Verify published Context Package files.',
      },
      verification: [{ kind: 'command', command: 'test', description: 'Verify files.' }],
    })
  );
  return createWorkerContextPackageFiles({
    workspaceId,
    threadId,
    turnId,
    workerRequestItemId: itemId,
    workerRequestBytes,
    includedItemIds: [itemId],
    contextBudgetTokens: 4096,
    materialSelections: [],
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Context Package root owner exclusion and marker fence', () => {
  it('Probe (c): unmarked root cleanup cannot race and delete a retry that owns a new root', async () => {
    const workspaceRoot = createWorkspaceRoot('probe-c-context-cleanup-');
    const packageRoot = join(
      workspaceRoot,
      'threads',
      threadId,
      'turns',
      turnId,
      'context-package'
    );
    // Seed an unmarked unfinished package directory (no package.json, no context-package.json).
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(packageRoot, 'instructions.md'), 'partial-unfinished');

    const staleFiles = packageFilesFor('Stale attempt that starts cleanup.');
    const retryFiles = packageFilesFor('Retry attempt that owns the new root.');
    const admission = new FileStorageAdmission(workspaceRoot, () => 0n);

    let cleanupEntered!: () => void;
    const cleanupReached = new Promise<void>((resolve) => {
      cleanupEntered = resolve;
    });
    let releaseCleanup!: () => void;
    const holdCleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });

    const realRm = fsPromises.rm.bind(fsPromises);
    let intercepted = 0;
    vi.spyOn(fsPromises, 'rm').mockImplementation((async (path, options) => {
      if (String(path) === packageRoot && intercepted === 0) {
        intercepted += 1;
        cleanupEntered();
        await holdCleanup;
      }
      return realRm(path, options);
    }) as typeof fsPromises.rm);
    syncBuiltinESMExports();

    const abortStale = new AbortController();
    const staleWrite = writeWorkerContextPackageFiles(workspaceRoot, staleFiles, {
      admission,
      signal: abortStale.signal,
    });
    void staleWrite.catch(() => {});

    // Wait until the stale attempt has observed absence of package.json and entered rm(packageRoot).
    await cleanupReached;

    // Launch the retry concurrently while the stale cleanup is held at the rm() boundary.
    // Observe real contention by forwarding the retry signal's abort-listener registration
    // (worker-context-package.ts waitForOwnerOrAbort) rather than waiting on a timer.
    const retryAbort = new AbortController();
    let resolveRetryBlocked!: () => void;
    const retryBlocked = new Promise<'blocked'>((resolve) => {
      resolveRetryBlocked = () => resolve('blocked');
    });
    const realAddEventListener = retryAbort.signal.addEventListener.bind(retryAbort.signal);
    vi.spyOn(retryAbort.signal, 'addEventListener').mockImplementation(((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions
    ) => {
      const result = realAddEventListener(type, listener, options);
      if (type === 'abort') resolveRetryBlocked();
      return result;
    }) as typeof retryAbort.signal.addEventListener);

    let cleanupReleased = false;
    let retrySettledBeforeRelease = false;
    const retryWrite = writeWorkerContextPackageFiles(workspaceRoot, retryFiles, {
      admission,
      signal: retryAbort.signal,
    }).then(
      (value) => {
        if (!cleanupReleased) retrySettledBeforeRelease = true;
        return value;
      },
      (error) => {
        if (!cleanupReleased) retrySettledBeforeRelease = true;
        throw error;
      }
    );

    try {
      const observed = await Promise.race([
        retryBlocked,
        retryWrite.then(
          () => 'settled' as const,
          () => 'settled' as const
        ),
      ]);
      expect(observed).toBe('blocked');
      expect(retrySettledBeforeRelease).toBe(false);
    } finally {
      // Abort the stale attempt (so it stops after physical cleanup settles) and release its rm().
      abortStale.abort(new Error('stale attempt superseded'));
      cleanupReleased = true;
      releaseCleanup();
    }

    const [staleResult, retryResult] = await Promise.allSettled([staleWrite, retryWrite]);

    expect(intercepted).toBe(1);
    expect(retrySettledBeforeRelease).toBe(false);
    expect(staleResult.status).toBe('rejected');
    expect(retryResult.status).toBe('fulfilled');
    expect(existsSync(join(packageRoot, 'package.json'))).toBe(true);
    for (const file of retryFiles.files) {
      expect(readFileSync(join(packageRoot, file.path))).toEqual(Buffer.from(file.bytes));
    }
  });

  it('Probe (c-marker): refuses publishing package.json readiness marker when authority drops after last member reservation', async () => {
    const workspaceRoot = createWorkspaceRoot('probe-c-context-marker-');
    const packageRoot = join(
      workspaceRoot,
      'threads',
      threadId,
      'turns',
      turnId,
      'context-package'
    );
    const files = packageFilesFor('Verify authority before marker rename.');
    const admission = new FileStorageAdmission(workspaceRoot, () => 0n);

    let current = true;
    let grants = 0;
    const realReserveAsync = admission.reserveAsync.bind(admission);
    vi.spyOn(admission, 'reserveAsync').mockImplementation((async (...args) => {
      const reservation = await realReserveAsync(...args);
      grants += 1;
      // Grant 1 is missing-directory capacity; grants 2..(files.length + 1) are the members, with package.json last.
      if (grants === files.files.length + 1) {
        const realAssertAvailableAsync = reservation.assertAvailableAsync.bind(reservation);
        return {
          ...reservation,
          assertAvailableAsync: async () => {
            await realAssertAvailableAsync();
            current = false;
          },
        };
      }
      return reservation;
    }) as typeof admission.reserveAsync);

    await expect(
      writeWorkerContextPackageFiles(workspaceRoot, files, {
        admission,
        assertCurrent: () => {
          if (!current) throw new Error('Context Package authority is no longer current.');
        },
      })
    ).rejects.toThrow('Context Package authority is no longer current.');

    expect(grants).toBe(files.files.length + 1);
    expect(existsSync(join(packageRoot, 'package.json'))).toBe(false);
    expect(existsSync(join(packageRoot, '.package.json.tmp'))).toBe(false);
  });

  it('A2: syncs required parent directories from deepest to shallowest before renaming package.json and refuses marker on parent sync failure', async () => {
    const workspaceRoot = createWorkspaceRoot('a2-context-parent-sync-');
    const threadsDir = join(workspaceRoot, 'threads');
    const threadDir = join(threadsDir, threadId);
    const turnsDir = join(threadDir, 'turns');
    const turnDir = join(turnsDir, turnId);
    const packageRoot = join(turnDir, 'context-package');
    const markerPath = join(packageRoot, 'package.json');
    const files = packageFilesFor('Verify parent directory durability before marker rename.');
    const admission = new FileStorageAdmission(workspaceRoot, () => 0n);

    const syncedDirs: string[] = [];
    let syncedBeforeMarker: string[] | undefined;
    const realOpen = fsPromises.open.bind(fsPromises);
    const realRename = fsPromises.rename.bind(fsPromises);
    vi.spyOn(fsPromises, 'open').mockImplementation((async (path, ...rest) => {
      const handle = await realOpen(path, ...rest);
      const target = String(path);
      const realSync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementation(async () => {
        await realSync();
        syncedDirs.push(target);
      });
      return handle;
    }) as typeof fsPromises.open);
    vi.spyOn(fsPromises, 'rename').mockImplementation((async (oldPath, newPath) => {
      if (String(newPath) === markerPath) syncedBeforeMarker = [...syncedDirs];
      return realRename(oldPath, newPath);
    }) as typeof fsPromises.rename);
    syncBuiltinESMExports();

    await writeWorkerContextPackageFiles(workspaceRoot, files, { admission });

    expect(syncedBeforeMarker).toBeDefined();
    for (const parentDir of [turnDir, turnsDir, threadDir, threadsDir, workspaceRoot]) {
      expect(syncedBeforeMarker).toContain(parentDir);
    }
    expect(syncedBeforeMarker!.indexOf(turnDir)).toBeLessThan(
      syncedBeforeMarker!.indexOf(turnsDir)
    );
    expect(syncedBeforeMarker!.indexOf(turnsDir)).toBeLessThan(
      syncedBeforeMarker!.indexOf(threadDir)
    );
    expect(syncedBeforeMarker!.indexOf(threadDir)).toBeLessThan(
      syncedBeforeMarker!.indexOf(threadsDir)
    );
    expect(syncedBeforeMarker!.indexOf(threadsDir)).toBeLessThan(
      syncedBeforeMarker!.indexOf(workspaceRoot)
    );

    // Part 2: a failing parent directory sync aborts before opening .package.json.tmp or creating package.json.
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    const failedWorkspaceRoot = createWorkspaceRoot('a2-context-parent-sync-fail-');
    const failedTurnDir = join(failedWorkspaceRoot, 'threads', threadId, 'turns', turnId);
    const failedPackageRoot = join(failedTurnDir, 'context-package');
    const realOpen2 = fsPromises.open.bind(fsPromises);
    vi.spyOn(fsPromises, 'open').mockImplementation((async (path, ...rest) => {
      const handle = await realOpen2(path, ...rest);
      if (String(path) === failedTurnDir) {
        vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('EIO: turn parent sync failed'));
      }
      return handle;
    }) as typeof fsPromises.open);
    syncBuiltinESMExports();

    await expect(
      writeWorkerContextPackageFiles(failedWorkspaceRoot, files, {
        admission: new FileStorageAdmission(failedWorkspaceRoot, () => 0n),
      })
    ).rejects.toThrow('EIO: turn parent sync failed');

    expect(existsSync(join(failedPackageRoot, 'package.json'))).toBe(false);
    expect(existsSync(join(failedPackageRoot, '.package.json.tmp'))).toBe(false);
  });
});
