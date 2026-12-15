import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { prepareNanoHostOwner } from '../app.js';
import type { CreateConfiguredTurnExecutorOptions } from '../runtime/turn-executor-factory.js';
import type { WorkerGovernanceTurnExecutorOptions } from '../runtime/worker-governance-turn-executor.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { type CoreDb, serverStoragePath } from '../storage/db.js';
import { nanoHostStoreDescriptor } from '../storage/nanohost-store-descriptor.js';
import type { StorageResult } from '../storage/storage-owner.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import { resumeDeletedWorkspaceReaping } from '../storage/workspace-lifecycle.js';

/** Provisions a private fixture and joins the real acknowledged Native and Core workers. */
export async function openAdmittedTestNanoHost(coreDb: CoreDb) {
  const { dataRoot } = coreDb;
  const worker = getControlStoreWorkerClient();
  const { path, contentMount } = nativeProductScope(dataRoot, { kind: 'server' });
  await worker.open({
    database: `core:${path}`,
    path,
    dataRoot,
    create: false,
    initialize: 'core',
    productOwner: { kind: 'server' },
    contentMount,
  });
  const provisioned = await worker.provisionServerOwner(dataRoot, nanoHostStoreDescriptor);
  if (provisioned.state !== 'ready') throw new Error(`NanoHost provision: ${provisioned.reason}`);
  return reopenAdmittedTestNanoHost(coreDb);
}

/** Rejoins the persisted Native owner after the fixture's previous generation exits. */
export async function reopenAdmittedTestNanoHost(coreDb: CoreDb) {
  await resumeDeletedWorkspaceReaping(coreDb);
  const storage = await prepareNanoHostOwner(coreDb, { enabled: () => true });
  if (storage.state !== 'ready') throw new Error(`NanoHost admission: ${storage.reason}`);
  latestAdmittedOwners.set(coreDb.dataRoot, storage.value.owner);
  latestAdmittedStorage.set(coreDb.dataRoot, storage.value);
  return storage;
}

type AdmittedTestNanoHostOwner = Extract<
  Awaited<ReturnType<typeof prepareNanoHostOwner>>,
  { state: 'ready' }
>['value']['owner'];
const latestAdmittedOwners = new Map<string, AdmittedTestNanoHostOwner>();
const latestAdmittedStorage = new Map<
  string,
  Extract<Awaited<ReturnType<typeof prepareNanoHostOwner>>, { state: 'ready' }>['value']
>();

/**
 * Returns the latest admitted NanoHost storage of this fixture root, if any: the App's
 * `nativeStorage` selection that production passes with each RuntimeTarget readiness.
 */
export function currentAdmittedTestNanoHostStorage(coreDb: Pick<CoreDb, 'dataRoot'>) {
  return latestAdmittedStorage.get(coreDb.dataRoot);
}

/** Returns the owner of the latest admitted NanoHost opening of this fixture root, if any. */
export function currentAdmittedTestNanoHostOwner(
  coreDb: Pick<CoreDb, 'dataRoot'>
): AdmittedTestNanoHostOwner | undefined {
  return latestAdmittedOwners.get(coreDb.dataRoot);
}

/**
 * Reads fixture evidence for an owner this process admitted.
 * Named snapshots are the production read. Caller SQL stays on a query-only
 * connection of that same fixture file; it is not a Main handle and it does not
 * restore `readAdmittedNanoHost`.
 */
export function readAdmittedTestNanoHost<Value>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  query: (sqlite: Database.Database) => Value
): Value {
  if (!latestAdmittedOwners.has(coreDb.dataRoot)) {
    throw new Error('NanoHost fixture read: missing');
  }
  const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
    fileMustExist: true,
    readonly: true,
  });
  try {
    sqlite.pragma('query_only = ON');
    return query(sqlite);
  } finally {
    sqlite.close();
  }
}

/**
 * The sync callback shape product fixtures still pass into observation.
 * It reads the admitted fixture file and returns a storage result.
 * It does not restore `owner.read` and it does not refuse a pending write.
 */
export function admittedTestNanoHostRead(coreDb: Pick<CoreDb, 'dataRoot'>) {
  return <Value>(query: (sqlite: Database.Database) => Value): StorageResult<'nanohost', Value> => {
    if (!latestAdmittedOwners.has(coreDb.dataRoot)) {
      return { state: 'unavailable', owner: 'nanohost', reason: 'missing' };
    }
    return { state: 'ready', value: readAdmittedTestNanoHost(coreDb, query) };
  };
}

/** Counts durable NanoHost object blobs through the admitted test-support seam. */
export function countAdmittedTestNanoHostObjectBlobs(coreDb: CoreDb): number {
  return readAdmittedTestNanoHost(
    coreDb,
    (sqlite) =>
      (sqlite.prepare('SELECT COUNT(*) AS c FROM nanohost_object_blobs').get() as { c: number }).c
  );
}

/**
 * Reads fixture evidence after any production NanoHost write in flight has been acknowledged.
 * A fixture Harness polls like the real Harness; the admitted reader refuses reads during a pending write.
 */
export async function readAdmittedTestNanoHostSettled<Value>(
  coreDb: CoreDb,
  query: (sqlite: Database.Database) => Value
): Promise<Value> {
  for (let attempt = 0; ; attempt += 1) {
    const probe = await getControlStoreWorkerClient().readNanoHostSnapshot(
      coreDb.dataRoot,
      'nanohost.pending-epoch-retirement',
      {}
    );
    if (probe.state === 'ready') return readAdmittedTestNanoHost(coreDb, query);
    if (attempt >= 1000) throw new Error(`NanoHost fixture read: ${probe.reason}`);
    await delay(5);
  }
}

/** Changes fixture bytes while the test owns an admitted NanoHost opening and has paused its writers. */
export function mutateAdmittedTestNanoHost<Value>(
  coreDb: CoreDb,
  mutate: (sqlite: Database.Database) => Value
): Value {
  readAdmittedTestNanoHost(coreDb, () => undefined);
  const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
    fileMustExist: true,
  });
  try {
    return sqlite.transaction(mutate).immediate(sqlite);
  } finally {
    sqlite.close();
  }
}

/** Changes only the original storage revision for the inspection use-site control. */
export function bumpAdmittedTestStorageRevision(
  coreDb: CoreDb,
  { storageRef, revision }: { storageRef: string; revision: number }
): number {
  return mutateAdmittedTestNanoHost(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'UPDATE worker_storage_bindings SET revision=revision+1 WHERE storage_ref=? AND revision=?'
        )
        .run(storageRef, revision).changes
  );
}

function openStoppedTestNanoHost(coreDb: Pick<CoreDb, 'dataRoot'>) {
  // The caller stops the owner first. Admission is an async snapshot, so this
  // sync opener no longer asks the removed Main reader whether the root is live.
  return new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), { fileMustExist: true });
}

/**
 * Reads the NanoHost file of a stopped fixture root (after its owner stopped, before a restart reopens it).
 * After K8 this evidence lives only in the NanoHost file, which a stopped root has not opened.
 */
export function readStoppedTestNanoHost<Value>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  query: (sqlite: Database.Database) => Value
): Value {
  const sqlite = openStoppedTestNanoHost(coreDb);
  try {
    return sqlite.transaction(query).deferred(sqlite);
  } finally {
    sqlite.close();
  }
}

/** Changes the NanoHost bytes of a stopped fixture root: the deliberate at-rest fault of a stopped owner. */
export function mutateStoppedTestNanoHost<Value>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  mutate: (sqlite: Database.Database) => Value
): Value {
  const sqlite = openStoppedTestNanoHost(coreDb);
  try {
    return sqlite.transaction(mutate).immediate(sqlite);
  } finally {
    sqlite.close();
  }
}

/** Seeds an exact fixture through a short-lived connection to the admitted NanoHost file. */
export async function seedAdmittedTestNanoHost(
  coreDb: CoreDb,
  seed: (sqlite: Database.Database) => void
) {
  const storage = await openAdmittedTestNanoHost(coreDb);
  mutateAdmittedTestNanoHost(coreDb, seed);
  return storage;
}

/**
 * The App's NanoHost recovery joins of the configured Worker lifecycle runtime (`app.ts`, keep identical):
 * fixtures that build the runtime by hand pass the same admitted owner entries production passes.
 * @param storage Ready admitted NanoHost storage of the fixture root.
 */
export function testNanoHostRecoveryJoins(storage: {
  value: { owner: AdmittedTestNanoHostOwner };
}) {
  const { owner } = storage.value;
  return {
    // NanoHostLifecycleOwner still picks removed owner.read. The value is the real owner.
    // @ts-expect-error W1-A-MIGRATE builder drops Pick<"read"> on NanoHostLifecycleOwner
    owner: { state: 'ready', value: owner },
    admitSubmission: owner.firstSubmission,
    harnessTurnLifecycle: owner.harnessTurnLifecycle,
    idleSandbox: {
      writeIdleHarnessDrain: owner.writeIdleHarnessDrain,
      releaseStorage: owner.releaseIdleSandboxStorage,
    },
    releaseTerminalScopes: owner.releaseTerminalScopes,
    writeStorageAttachment: owner.writeStorageAttachment,
    commitCloseout: owner.classifyRecovery,
  } satisfies NonNullable<CreateConfiguredTurnExecutorOptions['nanoHostRecovery']>;
}

/**
 * The configured factory's admitted NanoHost joins of the Worker executor (`turn-executor-factory.ts`, keep
 * identical): fixtures that construct `WorkerGovernanceTurnExecutor` by hand pass what the factory passes.
 * @param storage Ready admitted NanoHost storage of the fixture root.
 */
export function testWorkerExecutorNanoHostJoins(storage: {
  value: { owner: AdmittedTestNanoHostOwner };
}) {
  const joins = testNanoHostRecoveryJoins(storage);
  return {
    readNanoHostEnvironment: (read: (sqlite: Database.Database) => unknown) => {
      const dataRoot = dataRootForAdmittedOwner(storage.value.owner);
      if (!dataRoot)
        return {
          state: 'unavailable' as const,
          owner: 'nanohost' as const,
          reason: 'missing' as const,
        };
      return { state: 'ready' as const, value: readAdmittedTestNanoHost({ dataRoot }, read) };
    },
    admitNanoHostSubmission: joins.admitSubmission,
    commitNanoHostCloseout: joins.commitCloseout,
    releaseTerminalScopes: joins.releaseTerminalScopes,
  } satisfies Partial<WorkerGovernanceTurnExecutorOptions>;
}

function dataRootForAdmittedOwner(owner: AdmittedTestNanoHostOwner): string | undefined {
  for (const [dataRoot, admitted] of latestAdmittedOwners) {
    if (admitted === owner) return dataRoot;
  }
  return undefined;
}
