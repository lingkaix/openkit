import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LightAppSchemaInput } from '@openkit/protocol/retained';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lightAppDbPath, lightAppRoot } from '../storage/app-db.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { createDemoStore } from '../test-support/demo-store.js';
import {
  createLightApp,
  type KernelCommandContext,
  listLightAppSnapshots,
  rollbackLightAppSnapshot,
  updateLightAppSchema,
} from './commands.js';

const observed = vi.hoisted(() => ({
  collisionActive: false,
  collisionId: 'd5c713ce-5136-44ec-b14a-d19c2ebe4949',
  failUuidInRollback: false,
  trackedAppRoot: null as string | null,
  mainExistsSyncInAppRoot: [] as string[],
  mainReadOnlyOpens: [] as string[],
  mainExistingOpens: [] as string[],
  mainSyncedDirs: [] as string[],
  failNextParentSync: false,
}));

vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof import('node:crypto')>();
  return {
    ...crypto,
    randomUUID: () => {
      const inPublishRollback = new Error().stack?.includes('at publishRollback (') ?? false;
      if (observed.failUuidInRollback && inPublishRollback) {
        throw new Error('simulated candidate name failure');
      }
      if (observed.collisionActive && inPublishRollback) {
        return observed.collisionId;
      }
      return crypto.randomUUID();
    },
  };
});

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    existsSync: (path: Parameters<typeof fs.existsSync>[0]) => {
      if (
        observed.trackedAppRoot &&
        typeof path === 'string' &&
        path.startsWith(observed.trackedAppRoot)
      ) {
        observed.mainExistsSyncInAppRoot.push(path);
      }
      return fs.existsSync(path);
    },
  };
});

vi.mock('../storage/app-db.js', async (original) => {
  const appDb = await original<typeof import('../storage/app-db.js')>();
  return {
    ...appDb,
    openAppDbReadOnly: (path: string) => {
      observed.mainReadOnlyOpens.push(path);
      return appDb.openAppDbReadOnly(path);
    },
    openExistingAppDb: (dataRoot: string, workspaceId: string, appId: string) => {
      observed.mainExistingOpens.push(appDb.lightAppDbPath(dataRoot, workspaceId, appId));
      return appDb.openExistingAppDb(dataRoot, workspaceId, appId);
    },
  };
});

vi.mock('@openkit/storage', async (original) => {
  const storage = await original<typeof import('@openkit/storage')>();
  return {
    ...storage,
    syncCanonicalDirectoryAsync: async (path: string) => {
      observed.mainSyncedDirs.push(path);
      if (observed.failNextParentSync) {
        observed.failNextParentSync = false;
        const error = new Error('simulated parent sync EIO') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return storage.syncCanonicalDirectoryAsync(path);
    },
  };
});

const roots: string[] = [];

afterEach(async () => {
  observed.collisionActive = false;
  observed.failUuidInRollback = false;
  observed.trackedAppRoot = null;
  observed.mainExistsSyncInAppRoot.length = 0;
  observed.mainReadOnlyOpens.length = 0;
  observed.mainExistingOpens.length = 0;
  observed.mainSyncedDirs.length = 0;
  observed.failNextParentSync = false;
  vi.restoreAllMocks();
  await shutdownControlStoreWorkerClient();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Creates one isolated Core caller with a fresh Data Root. */
async function context(): Promise<KernelCommandContext> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'light-app-rollback-r4-'));
  roots.push(dataRoot);
  return {
    dataRoot,
    store: await createDemoStore({ dataRoot }),
    inflightCommands: new WeakMap(),
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    requestId: randomUUID(),
  };
}

/** Supplies fresh command lineage in the same authorized Workspace. */
function request(current: KernelCommandContext): KernelCommandContext {
  return { ...current, requestId: randomUUID() };
}

const schema: LightAppSchemaInput = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Contacts',
  purpose: 'Local annotations.',
  collections: [
    {
      name: 'contacts',
      type: 'base',
      description: 'Contacts.',
      fields: [
        { name: 'name', type: 'text', required: true, description: 'Name.' },
        { name: 'note', type: 'text', required: false, description: 'Recoverable annotation.' },
      ],
      indexes: [
        { unique: true, fields: ['name'] },
        { unique: false, fields: ['note'] },
      ],
    },
  ],
};

/** Retains stable IDs in an editable schema proposal. */
function proposal(app: Awaited<ReturnType<typeof createLightApp>>): LightAppSchemaInput {
  const { appId: _appId, schemaRevision: _revision, ...input } = app.schema!;
  return structuredClone(input);
}

/** Creates an App with one committed recovery snapshot at revision 1. */
async function seedAppWithSnapshot() {
  const ctx = await context();
  const app = await createLightApp(ctx, schema);
  const next = proposal(app);
  next.title = 'Updated contacts';
  await updateLightAppSchema(request(ctx), app.appId, 1, 1, next);
  const selected = listLightAppSnapshots(ctx.dataRoot, ctx.workspaceId, app.appId).snapshots[0]!;
  const appRoot = lightAppRoot(ctx.dataRoot, ctx.workspaceId, app.appId);
  return { ctx, app, selected, appRoot };
}

interface TrackedCharge {
  releaseCount: number;
  writtenBytes: number[];
}

/** Observes reserveAppRollback charges and appKernel preparedCapacity handoffs. */
function observeRollbackCharges() {
  const client = getControlStoreWorkerClient();
  const charges: TrackedCharge[] = [];
  const preparedCapacityArgs: unknown[] = [];
  const originalReserve = client.reserveAppRollback.bind(client);
  vi.spyOn(client, 'reserveAppRollback').mockImplementation((database, bytes) => {
    const reservation = originalReserve(database, bytes);
    const tracked: TrackedCharge = { releaseCount: 0, writtenBytes: [] };
    charges.push(tracked);
    const originalRelease = reservation.release.bind(reservation);
    const originalRecordWritten = reservation.recordWritten.bind(reservation);
    reservation.release = () => {
      tracked.releaseCount += 1;
      originalRelease();
    };
    reservation.recordWritten = (written: number) => {
      tracked.writtenBytes.push(written);
      originalRecordWritten(written);
    };
    return reservation;
  });
  const originalAppKernel = client.appKernel.bind(client);
  const appKernelSpy = vi
    .spyOn(client, 'appKernel')
    .mockImplementation((database, input, preparedCapacity, options) => {
      if (input.change.kind === 'rollback') {
        preparedCapacityArgs.push(preparedCapacity);
      }
      return originalAppKernel(database, input, preparedCapacity, options);
    });
  return { client, charges, preparedCapacityArgs, appKernelSpy, originalAppKernel };
}

describe('Light App rollback R4 ownership', () => {
  it('leaves an existing rollback candidate intact on failed exclusive create and releases only the failed caller charge once', async () => {
    const { ctx, app, selected, appRoot } = await seedAppWithSnapshot();
    const { charges, preparedCapacityArgs } = observeRollbackCharges();
    const candidatePath = join(appRoot, `restore-${observed.collisionId}.sqlite`);
    let intact: boolean | undefined;
    let firstError: unknown;
    let result: Awaited<ReturnType<typeof rollbackLightAppSnapshot>> | undefined;
    const first = request(ctx);
    const second = request(ctx);
    observed.collisionActive = true;
    try {
      result = await rollbackLightAppSnapshot(
        {
          ...first,
          async recheckAdmission() {
            if (intact !== undefined || !existsSync(candidatePath)) return;
            const before = readFileSync(candidatePath);
            expect(before.length).toBeGreaterThan(0);
            const error = await rollbackLightAppSnapshot(
              second,
              app.appId,
              2,
              selected.snapshotId
            ).catch((caught: unknown) => caught);
            expect(error).toMatchObject({ code: 'EEXIST' });
            intact = existsSync(candidatePath) && readFileSync(candidatePath).equals(before);
          },
        },
        app.appId,
        2,
        selected.snapshotId
      ).catch((caught: unknown) => {
        firstError = caught;
        return undefined;
      });
    } finally {
      observed.collisionActive = false;
    }
    expect(intact, 'candidate preserved after EEXIST').toBe(true);
    expect(firstError).toBeUndefined();
    expect(result?.schemaRevision).toBe(1);
    expect(result?.appRevision).toBe(3);
    expect(charges).toHaveLength(2);
    expect(charges[0]!.releaseCount).toBe(1);
    expect(charges[1]!.releaseCount).toBe(1);
    expect(preparedCapacityArgs).toEqual([undefined]);
    expect(readdirSync(appRoot).filter((name) => name.startsWith('restore-'))).toEqual([]);
  });

  it('runs fresh rollback, identical replay, and conflict replay without Main existsSync or Main SQLite opens', async () => {
    const { ctx, app, selected, appRoot } = await seedAppWithSnapshot();
    const { charges } = observeRollbackCharges();
    observed.mainReadOnlyOpens.length = 0;
    observed.mainExistingOpens.length = 0;
    observed.mainExistsSyncInAppRoot.length = 0;
    observed.trackedAppRoot = appRoot;

    const firstRequest = request(ctx);
    const restored = await rollbackLightAppSnapshot(
      firstRequest,
      app.appId,
      2,
      selected.snapshotId
    );
    expect(restored.schemaRevision).toBe(1);
    expect(restored.appRevision).toBe(3);
    expect(observed.mainReadOnlyOpens).toEqual([]);
    expect(observed.mainExistingOpens).toEqual([]);
    expect(observed.mainExistsSyncInAppRoot).toEqual([]);

    const restarted: KernelCommandContext = {
      ...firstRequest,
      store: await createDemoStore({ dataRoot: ctx.dataRoot }),
      inflightCommands: new WeakMap(),
    };
    const replayed = await rollbackLightAppSnapshot(restarted, app.appId, 2, selected.snapshotId);
    expect(replayed).toEqual(restored);
    expect(charges).toHaveLength(1);
    expect(observed.mainReadOnlyOpens).toEqual([]);
    expect(observed.mainExistingOpens).toEqual([]);
    expect(observed.mainExistsSyncInAppRoot).toEqual([]);

    await expect(
      rollbackLightAppSnapshot(restarted, app.appId, 99, selected.snapshotId)
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
    expect(charges).toHaveLength(1);
    expect(observed.mainReadOnlyOpens).toEqual([]);
    expect(observed.mainExistingOpens).toEqual([]);
    expect(observed.mainExistsSyncInAppRoot).toEqual([]);
    expect(readdirSync(appRoot).filter((name) => name.startsWith('restore-'))).toEqual([]);
  });

  it('does not reserve capacity when candidate path generation fails before preparation', async () => {
    const { ctx, app, selected, appRoot } = await seedAppWithSnapshot();
    const { charges } = observeRollbackCharges();
    observed.failUuidInRollback = true;
    try {
      await expect(
        rollbackLightAppSnapshot(request(ctx), app.appId, 2, selected.snapshotId)
      ).rejects.toThrow('simulated candidate name failure');
    } finally {
      observed.failUuidInRollback = false;
    }
    expect(charges).toHaveLength(0);
    expect(readdirSync(appRoot).filter((name) => name.startsWith('restore-'))).toEqual([]);
  });

  it('requires parent directory sync before releasing capacity on rollback-prepare not-committed fallback', async () => {
    const { ctx, app, selected, appRoot } = await seedAppWithSnapshot();
    const { charges, appKernelSpy, originalAppKernel } = observeRollbackCharges();
    appKernelSpy.mockImplementation(async (database, input, preparedCapacity, options) => {
      if (input.change.kind === 'rollback-prepare') {
        throw new ControlStoreWorkerError('sql-failed', 'not-committed');
      }
      return originalAppKernel(database, input, preparedCapacity, options);
    });

    observed.mainSyncedDirs.length = 0;
    observed.failNextParentSync = true;
    await expect(
      rollbackLightAppSnapshot(request(ctx), app.appId, 2, selected.snapshotId)
    ).rejects.toMatchObject({ name: 'ControlStoreWorkerError', commit: 'not-committed' });
    expect(observed.mainSyncedDirs).toContain(appRoot);
    expect(charges).toHaveLength(1);
    expect(charges[0]!.releaseCount).toBe(0);

    observed.mainSyncedDirs.length = 0;
    await expect(
      rollbackLightAppSnapshot(request(ctx), app.appId, 2, selected.snapshotId)
    ).rejects.toMatchObject({ name: 'ControlStoreWorkerError', commit: 'not-committed' });
    expect(observed.mainSyncedDirs).toContain(appRoot);
    expect(charges).toHaveLength(2);
    expect(charges[1]!.releaseCount).toBe(1);
  });

  it('keeps a single charge holder on proved promote and releases once without passing capacity to appKernel', async () => {
    const { ctx, app, selected, appRoot } = await seedAppWithSnapshot();
    const { charges, preparedCapacityArgs, appKernelSpy, originalAppKernel } =
      observeRollbackCharges();
    let releaseCountBeforePromoteReply: number | undefined;
    appKernelSpy.mockImplementation(async (database, input, preparedCapacity, options) => {
      if (input.change.kind === 'rollback') {
        preparedCapacityArgs.push(preparedCapacity);
        releaseCountBeforePromoteReply = charges[0]?.releaseCount;
      }
      return originalAppKernel(database, input, preparedCapacity, options);
    });

    const restored = await rollbackLightAppSnapshot(
      request(ctx),
      app.appId,
      2,
      selected.snapshotId
    );
    expect(restored.schemaRevision).toBe(1);
    expect(restored.appRevision).toBe(3);
    expect(preparedCapacityArgs).toEqual([undefined]);
    expect(releaseCountBeforePromoteReply).toBe(0);
    expect(charges).toHaveLength(1);
    expect(charges[0]!.writtenBytes).toHaveLength(1);
    expect(charges[0]!.writtenBytes[0]).toBeGreaterThan(0);
    expect(charges[0]!.releaseCount).toBe(1);
    expect(readdirSync(appRoot).filter((name) => name.startsWith('restore-'))).toEqual([]);
  });

  it('never discards by path and never releases capacity on unknown promotion', async () => {
    const { ctx, app, selected, appRoot } = await seedAppWithSnapshot();
    const { charges, preparedCapacityArgs, appKernelSpy, originalAppKernel } =
      observeRollbackCharges();
    let capturedCandidatePath: string | undefined;
    appKernelSpy.mockImplementation(async (database, input, preparedCapacity, options) => {
      if (input.change.kind === 'rollback') {
        preparedCapacityArgs.push(preparedCapacity);
        capturedCandidatePath = input.change.candidate.path;
        throw new ControlStoreWorkerError('unavailable', 'unknown');
      }
      return originalAppKernel(database, input, preparedCapacity, options);
    });

    await expect(
      rollbackLightAppSnapshot(request(ctx), app.appId, 2, selected.snapshotId)
    ).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      commit: 'unknown',
    });

    expect(preparedCapacityArgs).toEqual([undefined]);
    expect(capturedCandidatePath).toBeDefined();
    expect(existsSync(capturedCandidatePath!)).toBe(true);
    expect(charges).toHaveLength(1);
    expect(charges[0]!.releaseCount).toBe(0);
    expect(readdirSync(appRoot).some((name) => name.startsWith('restore-'))).toBe(true);
  });

  it('discards the owned candidate and releases capacity once on known non-commit refusal', async () => {
    const { ctx, app, selected, appRoot } = await seedAppWithSnapshot();
    const { charges, preparedCapacityArgs } = observeRollbackCharges();

    await expect(
      rollbackLightAppSnapshot(request(ctx), app.appId, 1, selected.snapshotId)
    ).rejects.toMatchObject({ code: 'conflict' });

    expect(preparedCapacityArgs).toEqual([undefined]);
    expect(charges).toHaveLength(1);
    expect(charges[0]!.releaseCount).toBe(1);
    expect(readdirSync(appRoot).filter((name) => name.startsWith('restore-'))).toEqual([]);
  });

  it('does not unlink a non-matching candidate inode and retains capacity when discard cannot prove owned absence', async () => {
    const { ctx, app, selected } = await seedAppWithSnapshot();
    const { charges, preparedCapacityArgs, appKernelSpy, originalAppKernel } =
      observeRollbackCharges();
    let substitutedPath: string | undefined;
    let substitutedIno: number | undefined;
    appKernelSpy.mockImplementation(async (database, input, preparedCapacity, options) => {
      if (input.change.kind === 'rollback') {
        preparedCapacityArgs.push(preparedCapacity);
        const candidatePath = input.change.candidate.path;
        const backupPath = `${candidatePath}.original`;
        renameSync(candidatePath, backupPath);
        copyFileSync(backupPath, candidatePath);
        substitutedPath = candidatePath;
        substitutedIno = lstatSync(candidatePath).ino;
      }
      return originalAppKernel(database, input, preparedCapacity, options);
    });

    await expect(
      rollbackLightAppSnapshot(request(ctx), app.appId, 2, selected.snapshotId)
    ).rejects.toMatchObject({
      code: 'unavailable',
      message: 'App rollback candidate identity changed.',
    });

    expect(preparedCapacityArgs).toEqual([undefined]);
    expect(substitutedPath).toBeDefined();
    expect(existsSync(substitutedPath!)).toBe(true);
    expect(lstatSync(substitutedPath!).ino).toBe(substitutedIno);
    expect(charges).toHaveLength(1);
    expect(charges[0]!.releaseCount).toBe(0);
    expect(existsSync(lightAppDbPath(ctx.dataRoot, ctx.workspaceId, app.appId))).toBe(true);
  });

  it('gives the completed receipt precedence over a concurrent conflicting retry in [99, 2] order without a second publication', async () => {
    const { ctx, app, selected, appRoot } = await seedAppWithSnapshot();
    const { charges, appKernelSpy, originalAppKernel } = observeRollbackCharges();
    const first = request(ctx);
    const restored = await rollbackLightAppSnapshot(first, app.appId, 2, selected.snapshotId);
    expect(restored.appRevision).toBe(3);
    expect(restored.schemaRevision).toBe(1);
    expect(charges).toHaveLength(1);

    let postCompletePrepares = 0;
    let postCompletePromotions = 0;
    appKernelSpy.mockImplementation((database, input, preparedCapacity, options) => {
      if (input.change.kind === 'rollback-prepare') postCompletePrepares += 1;
      if (input.change.kind === 'rollback') postCompletePromotions += 1;
      return originalAppKernel(database, input, preparedCapacity, options);
    });
    observed.mainReadOnlyOpens.length = 0;
    observed.mainExistingOpens.length = 0;
    observed.mainExistsSyncInAppRoot.length = 0;
    observed.trackedAppRoot = appRoot;

    const [changed, exact] = await Promise.allSettled([
      rollbackLightAppSnapshot(first, app.appId, 99, selected.snapshotId),
      rollbackLightAppSnapshot(first, app.appId, 2, selected.snapshotId),
    ]);

    expect(changed.status).toBe('rejected');
    expect((changed as PromiseRejectedResult).reason).toMatchObject({
      code: 'idempotency_key_conflict',
    });
    expect(exact.status).toBe('fulfilled');
    expect((exact as PromiseFulfilledResult<typeof restored>).value).toEqual(restored);
    expect(charges).toHaveLength(1);
    expect(postCompletePrepares).toBe(0);
    expect(postCompletePromotions).toBe(0);
    expect(observed.mainReadOnlyOpens).toEqual([]);
    expect(observed.mainExistingOpens).toEqual([]);
    expect(observed.mainExistsSyncInAppRoot).toEqual([]);
  });

  it('gives the completed receipt precedence over a concurrent conflicting retry in [2, 99] order without a second publication', async () => {
    const { ctx, app, selected, appRoot } = await seedAppWithSnapshot();
    const { charges, appKernelSpy, originalAppKernel } = observeRollbackCharges();
    const first = request(ctx);
    const restored = await rollbackLightAppSnapshot(first, app.appId, 2, selected.snapshotId);
    expect(restored.appRevision).toBe(3);
    expect(restored.schemaRevision).toBe(1);
    expect(charges).toHaveLength(1);

    let postCompletePrepares = 0;
    let postCompletePromotions = 0;
    appKernelSpy.mockImplementation((database, input, preparedCapacity, options) => {
      if (input.change.kind === 'rollback-prepare') postCompletePrepares += 1;
      if (input.change.kind === 'rollback') postCompletePromotions += 1;
      return originalAppKernel(database, input, preparedCapacity, options);
    });
    observed.mainReadOnlyOpens.length = 0;
    observed.mainExistingOpens.length = 0;
    observed.mainExistsSyncInAppRoot.length = 0;
    observed.trackedAppRoot = appRoot;

    const [exact, changed] = await Promise.allSettled([
      rollbackLightAppSnapshot(first, app.appId, 2, selected.snapshotId),
      rollbackLightAppSnapshot(first, app.appId, 99, selected.snapshotId),
    ]);

    expect(exact.status).toBe('fulfilled');
    expect((exact as PromiseFulfilledResult<typeof restored>).value).toEqual(restored);
    expect(changed.status).toBe('rejected');
    expect((changed as PromiseRejectedResult).reason).toMatchObject({
      code: 'idempotency_key_conflict',
    });
    expect(charges).toHaveLength(1);
    expect(postCompletePrepares).toBe(0);
    expect(postCompletePromotions).toBe(0);
    expect(observed.mainReadOnlyOpens).toEqual([]);
    expect(observed.mainExistingOpens).toEqual([]);
    expect(observed.mainExistsSyncInAppRoot).toEqual([]);
  });

  it('collapses concurrent fresh duplicate rollback requests without a second publication', async () => {
    const { ctx, app, selected, appRoot } = await seedAppWithSnapshot();
    const { charges, appKernelSpy, originalAppKernel } = observeRollbackCharges();
    let rollbackPromotions = 0;
    appKernelSpy.mockImplementation((database, input, preparedCapacity, options) => {
      if (input.change.kind === 'rollback') rollbackPromotions += 1;
      return originalAppKernel(database, input, preparedCapacity, options);
    });
    observed.mainReadOnlyOpens.length = 0;
    observed.mainExistingOpens.length = 0;
    observed.mainExistsSyncInAppRoot.length = 0;
    observed.trackedAppRoot = appRoot;

    const fresh = request(ctx);
    const [first, second] = await Promise.all([
      rollbackLightAppSnapshot(fresh, app.appId, 2, selected.snapshotId),
      rollbackLightAppSnapshot(fresh, app.appId, 2, selected.snapshotId),
    ]);

    expect(first.appRevision).toBe(3);
    expect(first.schemaRevision).toBe(1);
    expect(second).toEqual(first);
    expect(rollbackPromotions).toBe(1);
    expect(charges).toHaveLength(1);
    expect(charges[0]!.releaseCount).toBe(1);
    expect(observed.mainReadOnlyOpens).toEqual([]);
    expect(observed.mainExistingOpens).toEqual([]);
    expect(observed.mainExistsSyncInAppRoot).toEqual([]);
    expect(readdirSync(appRoot).filter((name) => name.startsWith('restore-'))).toEqual([]);
  });

  it('releases the second grant once with zero written bytes when a delayed miss collides with a committed receipt at preparation', async () => {
    const { ctx, app, selected, appRoot } = await seedAppWithSnapshot();
    const { charges, appKernelSpy, originalAppKernel } = observeRollbackCharges();
    let missReached!: () => void;
    const missArrived = new Promise<void>((resolve) => {
      missReached = resolve;
    });
    let releaseMiss!: () => void;
    const holdMiss = new Promise<void>((resolve) => {
      releaseMiss = resolve;
    });
    let heldOnce = false;
    let promotions = 0;
    appKernelSpy.mockImplementation(async (database, input, preparedCapacity, options) => {
      if (input.change.kind === 'rollback') {
        promotions += 1;
      }
      const reply = await originalAppKernel(database, input, preparedCapacity, options);
      if (
        !heldOnce &&
        input.change.kind === 'rollback-replay' &&
        input.change.expectedAppRevision === 99 &&
        reply === null
      ) {
        heldOnce = true;
        missReached();
        await holdMiss;
      }
      return reply;
    });

    const shared = request(ctx);
    const delayedChanged = rollbackLightAppSnapshot(shared, app.appId, 99, selected.snapshotId);
    try {
      await missArrived;
      const committed = await rollbackLightAppSnapshot(shared, app.appId, 2, selected.snapshotId);
      expect(committed.appRevision).toBe(3);
      expect(committed.schemaRevision).toBe(1);
      expect(promotions).toBe(1);
      expect(charges).toHaveLength(1);
      expect(charges[0]!.releaseCount).toBe(1);
    } finally {
      releaseMiss();
    }

    await expect(delayedChanged).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
    expect(heldOnce).toBe(true);
    expect(promotions).toBe(1);
    expect(charges).toHaveLength(2);
    expect(charges[0]!.releaseCount).toBe(1);
    expect(charges[1]!.writtenBytes).toEqual([]);
    expect(charges[1]!.releaseCount).toBe(1);
    expect(readdirSync(appRoot).filter((name) => name.startsWith('restore-'))).toEqual([]);
  });
});
