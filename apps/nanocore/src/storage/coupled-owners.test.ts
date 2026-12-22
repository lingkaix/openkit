import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mutateNanoHostRuntimeTargetOffMain } from '../runtime/nanohost-runtime-target-records.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import {
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  executeRegisteredStorageWrite,
} from './core-write-operation-table.js';
import { coreDbPath, serverStoragePath } from './fs-layout.js';
import { runLifecycleTransition } from './lifecycle-commit-p03.js';
import { applyServerOwnerJournal } from './migrate.js';
import { mutateWorkerStorageBindingOffMain } from './worker-storage-binding-storage-ops.js';

const HOST = 'nh_lost';
const AT = '2026-12-22T01:05:00.000Z';
let dataRoot: string;
let path: string;
let sandbox: string;
let physicalEpoch: string;

function createDatabase(file: string, baseline: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(
    readFileSync(
      fileURLToPath(new URL(`../../drizzle/${baseline}/0000_baseline.sql`, import.meta.url)),
      'utf8'
    )
  );
  db.close();
}

/** One Host that is online, with one Sandbox that it is starting. */
beforeEach(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'openkit-coupled-'));
  path = serverStoragePath(dataRoot, 'nanohost');
  createDatabase(coreDbPath(dataRoot), 'core');
  mkdirSync(dirname(path), { recursive: true });
  const nh = new Database(path);
  try {
    applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
    nh.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    nh.close();
  }
  physicalEpoch = allocateEntityId('hepoch');
  sandbox = allocateEntityId('sbxi');
  const target = { targetId: HOST, identityId: HOST, deploymentId: 'dep' };
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'allocate',
    ...target,
    observedAt: '2026-12-22T01:00:00.000Z',
  });
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'ready',
    ...target,
    connectionGeneration: 1,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch,
    receiptStoreId: 'a'.repeat(64),
    hostSequence: 1,
    observedAt: '2026-12-22T01:00:05.000Z',
  });
  const work = {
    workspaceId: allocateEntityId('ws'),
    threadId: allocateEntityId('th'),
    responsibleUserId: allocateEntityId('usr'),
    purpose: 'work' as const,
    layout: {
      family: 'openkit-base',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'x86_64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    } satisfies WorkerStorageLayout,
  };
  const now = '2026-12-22T01:01:00.000Z';
  const { contributorRef } = prepareWorkerStorageContributor(
    { storageRef: 'vol_1', workspaceId: work.workspaceId, contributors: [] },
    work,
    now,
    1
  );
  await mutateWorkerStorageBindingOffMain(dataRoot, {
    kind: 'create-and-reserve',
    ...work,
    storageRef: 'vol_1',
    expectedRevision: 1,
    deploymentId: 'dep',
    runtimeTargetId: HOST,
    launchId: 'launch_1',
    sandboxBindingRef: 'bind_1',
    authorizedContributorRefs: [contributorRef],
    sandboxAllocation: {
      sandboxRuntimeId: sandbox,
      sandboxBindingRef: 'bind_1',
      sandboxIntegrationBindingRef: 'int_1',
      sandboxCompatibilityKey: 'compat_1',
      originPhysicalEpoch: physicalEpoch,
      imageDigest: `sha256:${'b'.repeat(64)}`,
      createRequestId: 'req_1',
      allocDeadlineAt: '2026-12-22T01:10:00.000Z',
      maxActiveTurns: 1,
    },
    now,
  });
  await shutdownAllCoreStorageClients();
});
afterEach(() => rmSync(dataRoot, { recursive: true, force: true }));

/** Loses the Host in one registered operation, with what the test lets it do to its Sandbox. */
function loseHost(options: { readonly sandbox: 'lost' | 'refused' | 'refusal-caught' | 'left' }) {
  const operations = defineOwnerStorageOperations('Hosts', {
    lose: {
      kind: 'write',
      op: 'test.host.lose',
      families: ['nanohost'],
      lifecycleObjects: ['Host', 'Sandbox'],
      effects: () => [
        { object: 'Host', subjectKey: { targetId: HOST }, endsIn: ['Unreachable'] },
        { object: 'Sandbox', subjectKey: { sandboxRuntimeId: sandbox }, endsIn: ['Lost'] },
      ],
      validateInput: (payload: unknown) => payload,
      bindSubject: () => 'nanohost',
      authorize: () => ({ allowed: true as const, grant: true }),
      validateOutput: (value: unknown) => value,
      answer: { requested: () => HOST, key: (id: unknown) => id as string, project: () => HOST },
      receipt: { mode: 'none' },
      handler: ({ tx }): void => {
        if (options.sandbox !== 'left') {
          try {
            runLifecycleTransition(tx, {
              object: 'Sandbox',
              ownerModule: 'Execution',
              edgeId: 'S3',
              subjectKey: { sandboxRuntimeId: sandbox },
              expectedVersion: options.sandbox === 'lost' ? 0 : 7,
              originalKey: 'test-sandbox-lost',
              evidence: { kind: 'sandbox-host-loss', targetId: HOST, physicalEpoch },
              committedAt: AT,
              decide: () => ({ authorized: true, patch: { updatedAt: AT } }),
            });
          } catch (error) {
            if (options.sandbox !== 'refusal-caught') throw error;
          }
        }
        runLifecycleTransition(tx, {
          object: 'Host',
          ownerModule: 'Hosts',
          edgeId: 'H1',
          subjectKey: { targetId: HOST },
          expectedVersion: tx.get<{ version: string }>(
            `SELECT lifecycle_state || ':' || connection_generation AS version
             FROM nanohost_runtime_targets WHERE target_id = ?`,
            HOST
          )!.version,
          originalKey: 'test-host-lost',
          evidence: {
            kind: 'host-loss',
            cause: 'lease-expired',
            expectedPhysicalEpoch: physicalEpoch,
          },
          committedAt: AT,
          decide: () => ({
            authorized: true,
            patch: {
              predecessorFenced: true,
              ready: false,
              freshEmpty: false,
              physicalEpoch: null,
              observedAt: AT,
              reattachPending: false,
            },
          }),
        });
      },
    },
  });
  const db = new Database(path);
  try {
    executeRegisteredStorageWrite(
      createStorageOperationRegistry([operations]),
      db,
      'nanohost',
      'nanohost',
      undefined,
      'test.host.lose',
      {}
    );
  } finally {
    db.close();
  }
}

function stored() {
  const db = new Database(path, { readonly: true });
  try {
    return {
      host: db.prepare('SELECT lifecycle_state FROM nanohost_runtime_targets').pluck().get(),
      sandbox: db.prepare('SELECT lifecycle_state FROM sandbox_runtime_records').pluck().get(),
      records: db
        .prepare(
          `SELECT owner_module || ' ' || edge_id FROM lifecycle_original_commits
           WHERE original_key LIKE 'test-%' ORDER BY original_key`
        )
        .pluck()
        .all(),
    };
  } finally {
    db.close();
  }
}

it('loses a Host and what runs on it in one transaction, each under its own owner', () => {
  loseHost({ sandbox: 'lost' });
  expect(stored()).toEqual({
    host: 'Unreachable',
    sandbox: 'lost',
    records: ['Hosts H1', 'Execution S3'],
  });
});

it.each(['refused', 'refusal-caught', 'left'] as const)(
  'changes nothing when the Sandbox change is %s',
  (outcome) => {
    const before = stored();
    expect(() => loseHost({ sandbox: outcome })).toThrow();
    expect(stored()).toEqual(before);
  }
);

it('lets no other owner declare an object that is not its own', () => {
  const declare = (owner: 'History' | 'Execution', object: 'Sandbox' | 'Host') => () =>
    defineOwnerStorageOperations(owner, {
      take: {
        kind: 'write',
        op: 'test.take',
        families: ['nanohost'],
        lifecycleObjects: [object],
        effects: () => [],
        validateInput: (payload: unknown) => payload,
        bindSubject: () => 'nanohost',
        authorize: () => ({ allowed: true as const, grant: true }),
        validateOutput: (value: unknown) => value,
        answer: { requested: () => null, key: () => null, project: () => null },
        receipt: { mode: 'none' },
        handler: () => null,
      },
    });
  expect(declare('History', 'Sandbox')).toThrow('cannot declare');
  expect(declare('Execution', 'Host')).toThrow('cannot declare');
});
