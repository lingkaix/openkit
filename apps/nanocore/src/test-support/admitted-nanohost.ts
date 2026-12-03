import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { allocateEntityId, isEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { createApp, prepareNanoHostOwner } from '../app.js';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { createNanoHostOperationImplementations } from '../auth/nanohost-operations.js';
import { createOperationEngine } from '../operation-invocation.js';
import type { CreateConfiguredTurnExecutorOptions } from '../runtime/turn-executor-factory.js';
import type { WorkerGovernanceTurnExecutorOptions } from '../runtime/worker-governance-turn-executor.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { type CoreDb, serverStoragePath } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { nanoHostStoreDescriptor } from '../storage/nanohost-store-descriptor.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';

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

/** Enrolls a real Core-issued Host, using the supplied administrator when the fixture already has one. */
export async function enrollAdmittedTestNanoHost(
  coreDb: CoreDb,
  storage: Awaited<ReturnType<typeof openAdmittedTestNanoHost>>,
  existingAdministratorId?: string,
  tokenTtlMs = 60_000
) {
  const administratorId = existingAdministratorId ?? allocateEntityId('usr');
  const now = Date.now();
  const expiresAt = new Date(now + tokenTtlMs).toISOString();
  if (!existingAdministratorId)
    coreDb.sqlite
      .prepare(`INSERT INTO users (id, display_name, email, email_verified, image, created_at, updated_at, kind, last_seen_at)
        VALUES (?, 'Native Fixture Administrator', ?, false, NULL, ?, ?, 'human', NULL)`)
      .run(administratorId, `${administratorId}@example.invalid`, now, now);
  const admin = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: administratorId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt,
  });
  const credentialSlots = {
    A: {
      secretPath: join(coreDb.dataRoot, 'enrollment-A.token'),
      companionPath: join(coreDb.dataRoot, 'enrollment-A.meta'),
    },
    B: {
      secretPath: join(coreDb.dataRoot, 'enrollment-B.token'),
      companionPath: join(coreDb.dataRoot, 'enrollment-B.meta'),
    },
  };
  const { deploymentId } = readDataRootLayoutMarker(coreDb.dataRoot);
  const commitEnroll = storage.value.enrollTransport;
  if (!commitEnroll) throw new Error('Native fixture requires the writable enrollment owner.');
  const implementations = createNanoHostOperationImplementations({
    coreDb,
    mode: 'server',
    nanoHostConfig: {
      identityId: 'native-session-fixture',
      deploymentId,
      credentialRef: 'nanohost-transport:fixture',
      credentialSlots,
      bind: { host: '127.0.0.1', port: 4318 },
      rendezvousUrl: 'http://127.0.0.1',
    },
    nanoHostEnrollment: { storage, commitEnroll },
  });
  const invoke = createOperationEngine(implementations, { coreDb, dataRoot: coreDb.dataRoot });
  const enrolled = await invoke(
    'nanohost.enroll',
    { targetSlot: 'A', expiresAt },
    {
      kind: 'public',
      actor: {
        kind: 'token',
        userId: administratorId,
        tokenId: admin.tokenId,
        tokenScope: 'server-admin',
        tokenWorkspaceIds: [],
      },
    }
  );
  if (!isEntityId('host', enrolled.identityId))
    throw new Error('Native fixture requires a Core-issued Host.');
  let publicApp: ReturnType<typeof createApp> | undefined;
  return {
    ...enrolled,
    credentialSlots,
    secret: readFileSync(credentialSlots.A.secretPath, 'utf8'),
    /** Reads the original App API route with this real enrolled administrator's bearer. */
    readRuntimeTarget: async () => {
      publicApp ??= createApp({
        coreDb,
        mode: 'server',
        nanoHostStorage: storage,
        openKitConfig: {
          nanohost: {
            identityId: enrolled.identityId,
            deploymentId,
            credentialRef: 'nanohost-transport:fixture',
            credentialSlots,
            bind: { host: '127.0.0.1', port: 4318 },
            rendezvousUrl: 'http://127.0.0.1',
          },
        },
      });
      const response = await publicApp.request('/api/app/operations/nanohost.runtime-target', {
        method: 'POST',
        headers: { authorization: `Bearer ${admin.secret}`, 'content-type': 'application/json' },
        body: '{}',
      });
      if (response.status !== 200)
        throw Error('Authenticated public runtime observation unavailable');
      return response.json();
    },
  };
}

/** Rejoins the persisted Native owner after the fixture's previous generation exits. */
export async function reopenAdmittedTestNanoHost(coreDb: CoreDb) {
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

/** Reads fixture evidence from the same acknowledged NanoHost generation as production. */
export function readAdmittedTestNanoHost<Value>(
  coreDb: CoreDb,
  query: (sqlite: Database.Database) => Value
): Value {
  const result = getControlStoreWorkerClient().readAdmittedNanoHost(coreDb.dataRoot, query);
  if (result.state !== 'ready') throw new Error(`NanoHost fixture read: ${result.reason}`);
  return result.value;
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
    const result = getControlStoreWorkerClient().readAdmittedNanoHost(coreDb.dataRoot, query);
    if (result.state === 'ready') return result.value;
    if (attempt >= 1000) throw new Error(`NanoHost fixture read: ${result.reason}`);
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

function openStoppedTestNanoHost(coreDb: Pick<CoreDb, 'dataRoot'>) {
  // A stopped root has no admitted generation; refuse to bypass a running owner.
  const opening = getControlStoreWorkerClient().readAdmittedNanoHost(
    coreDb.dataRoot,
    () => undefined
  );
  if (opening.state === 'ready') throw new Error('NanoHost fixture root is not stopped.');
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
    owner: { state: 'ready', value: owner },
    admitSubmission: owner.firstSubmission,
    harnessTurnLifecycle: owner.harnessTurnLifecycle,
    idleSandbox: {
      writeIdleHarnessDrain: owner.writeIdleHarnessDrain,
      releaseStorage: owner.releaseIdleSandboxStorage,
    },
    readWorkerCompletion: owner.readWorkerCompletion,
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
    readNanoHostEnvironment: (read) => storage.value.owner.read(read),
    admitNanoHostSubmission: joins.admitSubmission,
    commitNanoHostCloseout: joins.commitCloseout,
    releaseTerminalScopes: joins.releaseTerminalScopes,
  } satisfies Partial<WorkerGovernanceTurnExecutorOptions>;
}
