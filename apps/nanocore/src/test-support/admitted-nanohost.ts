import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { prepareNanoHostOwner } from '../app.js';
import type { CreateConfiguredTurnExecutorOptions } from '../runtime/turn-executor-factory.js';
import type { WorkerGovernanceTurnExecutorOptions } from '../runtime/worker-governance-turn-executor.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreWriteReadQueryMap, NanoHostSnapshotQuery } from '../storage/core-write-reads.js';
import { type CoreDb, serverStoragePath } from '../storage/db.js';
import { nanoHostStoreDescriptor } from '../storage/nanohost-store-descriptor.js';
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
 * Confirms the admitted owner can answer a snapshot.
 * Unavailable stays unavailable: only a ready row passes.
 */
export async function assertAdmittedNanoHostReady(coreDb: Pick<CoreDb, 'dataRoot'>): Promise<void> {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  const ready = await owner.readSnapshot('nanohost.available', []);
  switch (ready.state) {
    case 'ready':
      return;
    case 'unavailable':
      throw new Error(`NanoHost fixture read: ${ready.reason}`);
    default: {
      const unreachable: never = ready;
      throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
    }
  }
}

/**
 * Reads one backend session through the admitted owner.
 * A missing owner or an unready snapshot throws. A ready null is a missing row.
 */
export async function readAdmittedBackendSession(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  attemptId: string
) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  const result = await owner.readSnapshot('nanohost.backend-session', { attemptId });
  switch (result.state) {
    case 'ready':
      return result.value;
    case 'unavailable':
      throw new Error(`NanoHost fixture read: ${result.reason}`);
    default: {
      const unreachable: never = result;
      throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
    }
  }
}

/**
 * Reads one named NanoHost snapshot through the admitted owner.
 * A missing owner or an unready snapshot throws. A ready null is a missing row.
 */
export async function readAdmittedNanoHostNamed<Name extends NanoHostSnapshotQuery>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  name: Name,
  params: Readonly<CoreWriteReadQueryMap[Name]['params']>
): Promise<CoreWriteReadQueryMap[Name]['result']> {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  const result = await owner.readSnapshot(name, params);
  switch (result.state) {
    case 'ready':
      return result.value;
    case 'unavailable':
      throw new Error(`NanoHost fixture read: ${result.reason}`);
    default: {
      const unreachable: never = result;
      throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
    }
  }
}

/**
 * Reads the sandbox runtime rows of one target through the admitted named snapshot.
 * The row is `SandboxRuntimeSnapshotRow`: targetId, sandboxBindingRef, incarnationId,
 * physicalEpoch, ingressSealed. It does not include lifecycle_state or the raw table columns.
 */
export async function readAdmittedSandboxRuntimeRecords(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  targetId: string
) {
  return readAdmittedNanoHostNamed(coreDb, 'nanohost.sandbox-runtime-records', { targetId });
}

/**
 * Reads the resident Worker of one thread through the admitted named snapshot.
 * Replaces `readAdmittedTestNanoHost(core, (sqlite) => readResidentWorker(sqlite, scope))`.
 */
export async function readAdmittedResidentWorker(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  scope: { readonly workspaceId: string; readonly threadId: string }
) {
  return readAdmittedNanoHostNamed(coreDb, 'nanohost.resident-worker', [scope]);
}

/**
 * The callback reader is not an admitted owner read.
 * A zero-argument callback is the readiness fence; callers use `assertAdmittedNanoHostReady`.
 * A callback that needs rows needs a named snapshot.
 */
export function readAdmittedTestNanoHost<Value>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  query: (sqlite: Database.Database) => Value
): Value {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  if (query.length === 0) {
    throw new Error('NanoHost fixture read: await assertAdmittedNanoHostReady.');
  }
  throw new Error('NanoHost fixture read requires a named snapshot.');
}

/** Object-blob rows belong to Core. Count them when the test-only row-read seam is posted. */
export function countAdmittedTestNanoHostObjectBlobs(_coreDb: CoreDb): Promise<number> {
  return Promise.reject(new Error('Core object-blob rows wait for the test-only row-read seam.'));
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
    const owner = currentAdmittedTestNanoHostOwner(coreDb);
    if (owner) {
      const ready = await owner.readSnapshot('nanohost.available', []);
      if (ready.state === 'ready') {
        if (query.length === 0) {
          const fence = query as (connection?: Database.Database) => Value;
          return fence();
        }
        throw new Error('NanoHost fixture read requires a named snapshot.');
      }
      if (attempt >= 1000) {
        if (ready.state === 'unavailable') {
          throw new Error(`NanoHost fixture read: ${ready.reason}`);
        }
        const unreachable: never = ready;
        throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
      }
    } else if (attempt >= 1000) {
      throw new Error('NanoHost fixture read: missing');
    }
    await delay(5);
  }
}

/**
 * Assertion read of one committed NanoHost aggregate.
 * Opens a separate read-only handle on the NanoHost file, runs the query, and closes it.
 */
export function readAdmittedNanoHostAggregate<Row>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  sql: string
): Row {
  const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return sqlite.prepare(sql).get() as Row;
  } finally {
    sqlite.close();
  }
}

/**
 * Test-only read of the NanoHost file.
 * Opens a separate read-only handle, runs the read, and closes it.
 * The value feeds expect() or a stock or modeled NanoHost peer's own state.
 * It does not replace a product answer, does not become the expected value of a product reply, and does not feed admission.
 */
export function readTestEvidence<Value>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  read: (sqlite: Database.Database) => Value
): Value {
  const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return read(sqlite);
  } finally {
    sqlite.close();
  }
}

/** Changes fixture bytes while the test owns an admitted NanoHost opening and has paused its writers. */
export async function mutateAdmittedTestNanoHost<Value>(
  coreDb: CoreDb,
  mutate: (sqlite: Database.Database) => Value
): Promise<Value> {
  await assertAdmittedNanoHostReady(coreDb);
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
export async function bumpAdmittedTestStorageRevision(
  coreDb: CoreDb,
  { storageRef, revision }: { storageRef: string; revision: number }
): Promise<number> {
  return await mutateAdmittedTestNanoHost(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'UPDATE worker_storage_bindings SET revision=revision+1 WHERE storage_ref=? AND revision=?'
        )
        .run(storageRef, revision).changes
  );
}

async function openStoppedTestNanoHost(coreDb: Pick<CoreDb, 'dataRoot'>) {
  // A ready snapshot is a live owner. Unavailable is not a ready opening, so the stopped file remains readable.
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (owner) {
    const opening = await owner.readSnapshot('nanohost.available', []);
    if (opening.state === 'ready') throw new Error('NanoHost fixture root is not stopped.');
  }
  return new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), { fileMustExist: true });
}

/**
 * Reads the NanoHost file of a stopped fixture root (after its owner stopped, before a restart reopens it).
 * After K8 this evidence lives only in the NanoHost file, which a stopped root has not opened.
 */
export async function readStoppedTestNanoHost<Value>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  query: (sqlite: Database.Database) => Value
): Promise<Value> {
  const sqlite = await openStoppedTestNanoHost(coreDb);
  try {
    return sqlite.transaction(query).deferred(sqlite);
  } finally {
    sqlite.close();
  }
}

/** Changes the NanoHost bytes of a stopped fixture root: the deliberate at-rest fault of a stopped owner. */
export async function mutateStoppedTestNanoHost<Value>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  mutate: (sqlite: Database.Database) => Value
): Promise<Value> {
  const sqlite = await openStoppedTestNanoHost(coreDb);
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
  await mutateAdmittedTestNanoHost(coreDb, seed);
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
    readNanoHostEnvironment: storage.value.owner.readSnapshot,
    admitNanoHostSubmission: joins.admitSubmission,
    commitNanoHostCloseout: joins.commitCloseout,
    releaseTerminalScopes: joins.releaseTerminalScopes,
  } satisfies Partial<WorkerGovernanceTurnExecutorOptions>;
}
