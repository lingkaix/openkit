import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Worker as NativeWorker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { policyDigest, sha256Hex } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import { createBetterAuth } from '../auth/better-auth.js';
import type { Actor } from '../auth/identity.js';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { recordCoreHarnessConsumption } from '../runtime/core-journal-records.js';
import {
  closeSchedulerExecutionAttemptWithFence,
  markSchedulerExecutionAttemptClosing,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  readExecutionJournalRoot,
  settleExecutionJournalStep,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
  writeExecutionJournalIntent,
} from '../runtime/execution-journal.js';
import {
  createNanoHostEffectRequest,
  nanoHostBackendSessionId,
  nanoHostSandboxId,
} from '../runtime/nanohost-effect-identity.js';
import {
  assertCurrentWorkerCredentialAuthority,
  readVaultRequesterAuthority,
} from '../runtime/worker-credential-authority.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  recordTestAgentEnvironmentPackage,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  type ResolvedAgentEnvironmentProviderCredential,
  type ResolvedAgentEnvironmentRuntimeFileCredential,
  resolveAgentEnvironmentPackage,
  resolveAgentSessionCompatibilityKey,
} from '../test-support/prepared-agent-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { createVaultGrant, getVaultGrant } from '../vault/vault-grants.js';
import {
  advanceActiveVaultReferenceVersion,
  createVaultReference,
  createVaultReferenceWithInsertEvidence,
  getVaultReference,
  rebindWorkspaceVaultReference,
} from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { createVaultInjectionPlan, getVaultInjectionPlan } from '../vault-injection-plans.js';
import {
  type CreateVaultInjectionReceiptInput,
  createVaultInjectionReceipt,
  getVaultInjectionReceipt,
  listVaultInjectionReceipts,
} from '../vault-injection-receipts.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { commandInputHash } from './control-store-input.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import {
  CONTROL_WORKER_LIMITS,
  CONTROL_WORKER_VERSION,
  controlWorkerInputBytes,
  isControlWorkerRequest,
} from './control-store-worker-protocol.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { applyMigrations } from './migrate.js';
import { importUnboundWorkspaceVaultReference } from './test-support/vault-retained-fixtures.js';
import {
  CORE_VAULT_CREDENTIAL_WRITER,
  ControlVaultInputSchema,
  decodeVaultCredentialWriterJson,
  HarnessLoginMetadataSchema,
  HarnessLoginObservationsSchema,
  mapVaultReferenceRow,
  VaultReferenceRecordSchema,
  type VaultReferenceRow,
  vaultCredentialWriterOf,
} from './vault-native-codecs.js';
import { nativeProductScope } from './workspace-file-records.js';

const interception = vi.hoisted(() => ({
  workers: [] as NativeWorker[],
  replies: [] as Array<() => void>,
  gate: undefined as SharedArrayBuffer | undefined,
}));

// This wraps real SQLite and reply delivery in the actual Worker; it replaces no product writer.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      override emit(event: string | symbol, ...args: unknown[]): boolean {
        const reply = args[0] as { operation?: string; status?: string } | undefined;
        const gate = interception.gate && new Int32Array(interception.gate);
        if (
          event === 'message' &&
          reply?.operation === 'vault' &&
          reply.status === 'ok' &&
          gate &&
          Atomics.load(gate, 6) === 1 &&
          Atomics.compareExchange(gate, 7, 0, 1) === 0
        ) {
          interception.replies.push(() => {
            super.emit(event, ...args);
          });
          return true;
        }
        return super.emit(event, ...args);
      }

      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        if (!interception.gate) {
          super(filename, options);
          interception.workers.push(this);
          return;
        }
        const require = createRequire(import.meta.url);
        const prelude = `
          const {workerData, parentPort} = require('node:worker_threads');
          const Database = require(workerData.databaseModule);
          const originalExec = Database.prototype.exec;
          const gate = workerData.gate;
          function hold(point) {
            if (Atomics.load(gate, 0) === point &&
                Atomics.compareExchange(gate, 1, 0, 1) === 0)
              Atomics.wait(gate, 2, 0);
          }
          parentPort.on('message', value => {
            if (value.operation === 'vault') Atomics.add(gate, 5, 1);
          });
          Database.prototype.exec = function(sql) {
            if (/^BEGIN(?:\\s|$)/i.test(sql)) hold(1);
            if (/^COMMIT$/i.test(sql)) {
              Atomics.store(gate, 4, this.pragma('synchronous', {simple: true}));
              hold(2);
            }
            const result = originalExec.call(this, sql);
            if (/^COMMIT$/i.test(sql)) {
              Atomics.add(gate, 3, 1);
              hold(3);
            }
            return result;
          };
        `;
        const entry = options?.eval
          ? String(filename)
          : `import(${JSON.stringify(String(filename))});`;
        super(prelude + entry, {
          ...options,
          eval: true,
          workerData: {
            ...options?.workerData,
            databaseModule: require.resolve('better-sqlite3'),
            gate: new Int32Array(interception.gate),
          },
        });
        interception.workers.push(this);
      }
    },
  };
});

const fixtures: Array<{
  gate: Int32Array;
  joinOperations(): Promise<void>;
  close(): void;
  mainWrites(): number;
}> = [];
const referenceId = 'vault_00000000-0000-7a76-a462-96e7448d3d9c';
const workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201';
const clock = '2026-08-08T00:00:00.000Z';

/** Opens real storage before arming faults or Main DML denial; no backend material is involved. */
async function fixture(unbound = false) {
  const root = mkdtempSync(join(tmpdir(), 'vault-boundary-'));
  const db = openCoreDb(root);
  const gateBuffer = new SharedArrayBuffer(32);
  const gate = new Int32Array(gateBuffer);
  const pending = new Set<Promise<unknown>>();
  let mainWrites = 0;
  fixtures.push({
    gate,
    mainWrites: () => mainWrites,
    async joinOperations() {
      while (pending.size) await Promise.all([...pending]);
    },
    close() {
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    },
  });
  applyMigrations(db);
  if (unbound)
    importUnboundWorkspaceVaultReference(db, {
      referenceId,
      workspaceId,
      displayName: 'Retained native reference',
      secretKind: 'provider-api-key',
      backendKind: 'encrypted-file',
      now: () => clock,
    });
  interception.gate = gateBuffer;
  const scope = nativeProductScope(root, { kind: 'server' });
  await getControlStoreWorkerClient().open({
    database: `core:${scope.path}`,
    path: scope.path,
    create: false,
    initialize: 'core',
    dataRoot: root,
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  const prepare = db.sqlite.prepare.bind(db.sqlite);
  const exec = db.sqlite.exec.bind(db.sqlite);
  const deny = (sql: string) => {
    if (
      /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/iu.test(sql) &&
      /\bvault_references\b/iu.test(sql)
    ) {
      mainWrites++;
      throw new Error('Vault reference mutation executed on Main.');
    }
  };
  vi.spyOn(db.sqlite, 'prepare').mockImplementation((sql) => {
    deny(sql);
    return prepare(sql);
  });
  vi.spyOn(db.sqlite, 'exec').mockImplementation((sql) => {
    deny(sql);
    return exec(sql);
  });
  return {
    db,
    gate,
    commits: () => Atomics.load(gate, 3),
    submissions: () => Atomics.load(gate, 5),
    // Only the Storage-owned fixture changes the retained row while BEGIN has not executed.
    fixtureSql: (sql: string): Database.Statement => prepare(sql),
    start<T>(work: () => Promise<T>) {
      let settled = false;
      const result = Promise.resolve()
        .then(work)
        .then(
          (value) => {
            settled = true;
            return { ok: true as const, value };
          },
          (error: unknown) => {
            settled = true;
            return { ok: false as const, error };
          }
        );
      pending.add(result);
      void result.then(() => pending.delete(result));
      return { result, settled: () => settled };
    },
  };
}

/** Releases native execution separately from the original Main acknowledgement delivery. */
function releaseNative(gate: Int32Array): void {
  Atomics.store(gate, 2, 1);
  Atomics.notify(gate, 2);
}

function deliverReplies(): void {
  for (const deliver of interception.replies.splice(0)) deliver();
}

afterEach(async () => {
  for (const f of fixtures) {
    Atomics.store(f.gate, 0, 0);
    Atomics.store(f.gate, 6, 0);
    releaseNative(f.gate);
  }
  deliverReplies();
  for (const f of fixtures) await f.joinOperations();
  await shutdownControlStoreWorkerClient();
  for (const worker of interception.workers.splice(0)) await worker.terminate();
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) {
    const writes = f.mainWrites();
    f.close();
    expect(writes).toBe(0);
  }
  interception.gate = undefined;
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Holds before BEGIN, before COMMIT, or after actual COMMIT and before any reply. */
function arm(f: Fixture, point: 1 | 2 | 3, holdReply = false): void {
  Atomics.store(f.gate, 0, point);
  Atomics.store(f.gate, 1, 0);
  Atomics.store(f.gate, 2, 0);
  Atomics.store(f.gate, 6, holdReply ? 1 : 0);
  Atomics.store(f.gate, 7, 0);
}

/** Uses only the original test deadline; early operation settlement fails the boundary oracle. */
async function reached(
  f: Fixture,
  operation: { settled(): boolean },
  point: 'native' | 'reply' = 'native'
): Promise<void> {
  const index = point === 'native' ? 1 : 7;
  while (Atomics.load(f.gate, index) === 0 && !operation.settled()) await nextTurn();
  expect(Atomics.load(f.gate, index)).toBe(1);
  expect(operation.settled()).toBe(false);
}

function createInput() {
  return {
    referenceId,
    ownerScope: 'server' as const,
    displayName: 'Native reference',
    secretKind: 'provider-api-key',
    backendKind: 'encrypted-file',
    now: () => clock,
  };
}

describe('Vault native ownership', () => {
  it('creates a reference through the public owner while Main DML is denied', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vault-native-'));
    const db = openCoreDb(root);
    const restore: Array<() => void> = [];
    try {
      applyMigrations(db);
      const scope = nativeProductScope(root, { kind: 'server' });
      await getControlStoreWorkerClient().open({
        database: `core:${scope.path}`,
        path: scope.path,
        create: false,
        initialize: 'core',
        dataRoot: root,
        productOwner: scope.owner,
        contentMount: scope.contentMount,
      });

      // Deny the deciding Main write only after valid setup and the real Worker open ACK.
      let mainWrites = 0;
      const denyMainWrite = (sql: string) => {
        if (
          /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/iu.test(sql) &&
          /\bvault_references\b/iu.test(sql)
        ) {
          mainWrites++;
          throw new Error('Vault reference mutation executed on Main.');
        }
      };
      const prepare = db.sqlite.prepare.bind(db.sqlite);
      const exec = db.sqlite.exec.bind(db.sqlite);
      const prepareSpy = vi.spyOn(db.sqlite, 'prepare').mockImplementation((sql) => {
        denyMainWrite(sql);
        return prepare(sql);
      });
      restore.push(() => prepareSpy.mockRestore());
      const execSpy = vi.spyOn(db.sqlite, 'exec').mockImplementation((sql) => {
        denyMainWrite(sql);
        return exec(sql);
      });
      restore.push(() => execSpy.mockRestore());

      const referenceId = 'vault_00000000-0000-7a76-a462-96e7448d3d9c';
      const now = '2026-08-08T00:00:00.000Z';
      // Storage owns the native writer and covering FULL acknowledgement; material stays absent.
      const created = await createVaultReferenceWithInsertEvidence(db, {
        referenceId,
        ownerScope: 'server',
        displayName: 'Native reference',
        secretKind: 'provider-api-key',
        backendKind: 'encrypted-file',
        now: () => now,
      });

      expect(created).toEqual({
        inserted: true,
        reference: {
          referenceId,
          ownerScope: 'server',
          workspaceId: null,
          userId: null,
          displayName: 'Native reference',
          secretKind: 'provider-api-key',
          backendKind: 'encrypted-file',
          backendLocator: null,
          status: 'active',
          currentVersion: 1,
          createdAt: now,
          updatedAt: now,
        },
      });
      expect(getVaultReference(db, referenceId)).toEqual(created.reference);
      expect(mainWrites).toBe(0);
    } finally {
      await shutdownControlStoreWorkerClient();
      for (const reset of restore.reverse()) reset();
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Vault native commit boundaries', () => {
  it('withholds the public result until actual FULL COMMIT and its covering acknowledgement', async () => {
    const f = await fixture();
    const before = f.commits();
    arm(f, 2, true);
    const pending = f.start(() => createVaultReferenceWithInsertEvidence(f.db, createInput()));
    await reached(f, pending);
    expect(f.submissions()).toBe(1);
    expect(Atomics.load(f.gate, 4)).toBe(2);
    expect(f.commits()).toBe(before);
    expect(getVaultReference(f.db, referenceId)).toBeNull();

    releaseNative(f.gate);
    await reached(f, pending, 'reply');
    const committed = getVaultReference(f.db, referenceId);
    expect(committed).toMatchObject({ referenceId, currentVersion: 1, status: 'active' });
    expect(f.commits()).toBe(before + 1);
    expect(pending.settled()).toBe(false);

    deliverReplies();
    expect(await pending.result).toEqual({
      ok: true,
      value: { inserted: true, reference: committed },
    });
    expect(f.submissions()).toBe(1);
  });

  it('keeps an actual committed reference unknown when its acknowledgement is lost without retry', async () => {
    const f = await fixture();
    const before = f.commits();
    arm(f, 3);
    const pending = f.start(() => createVaultReferenceWithInsertEvidence(f.db, createInput()));
    await reached(f, pending);
    const committed = getVaultReference(f.db, referenceId);
    expect(committed).toMatchObject({ referenceId, currentVersion: 1, status: 'active' });
    expect(Atomics.load(f.gate, 4)).toBe(2);
    expect(f.commits()).toBe(before + 1);
    expect(f.submissions()).toBe(1);

    const worker = interception.workers.at(-1);
    expect(worker).toBeDefined();
    await worker!.terminate();
    const outcome = await pending.result;
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('The lost covering acknowledgement reported success.');
    expect(outcome.error).toBeInstanceOf(ControlStoreWorkerError);
    expect(outcome.error).toMatchObject({ commit: 'unknown' });
    expect(getVaultReference(f.db, referenceId)).toEqual(committed);
    expect(f.commits()).toBe(before + 1);
    expect(f.submissions()).toBe(1);
  });

  it('uses the current stored version after waiting before BEGIN without overwriting its newer row', async () => {
    const f = await fixture();
    await createVaultReference(f.db, createInput());
    arm(f, 1);
    const pending = f.start(() =>
      advanceActiveVaultReferenceVersion(f.db, {
        expectedWriterGeneration: 0,
        referenceId,
        currentVersion: 2,
        now: () => '2026-08-08T00:01:00.000Z',
      })
    );
    await reached(f, pending);
    expect(f.submissions()).toBe(2);
    // This is a fixture change to the same authoritative database, not another product admission.
    f.fixtureSql(
      'UPDATE vault_references SET current_version = 3, updated_at = ? WHERE reference_id = ?'
    ).run('2026-08-08T00:02:00.000Z', referenceId);
    const current = getVaultReference(f.db, referenceId);
    expect(current).toMatchObject({ currentVersion: 3, updatedAt: '2026-08-08T00:02:00.000Z' });
    releaseNative(f.gate);
    expect(await pending.result).toMatchObject({
      ok: false,
      error: { message: `Vault reference version must advance by exactly one: ${referenceId}` },
    });
    expect(getVaultReference(f.db, referenceId)).toEqual(current);
    expect(f.submissions()).toBe(2);
  });

  it('refuses rebind after the retained reference becomes bound before BEGIN', async () => {
    const f = await fixture(true);
    expect(getVaultReference(f.db, referenceId)).toMatchObject({
      workspaceId,
      status: 'unbound',
      currentVersion: 0,
    });
    arm(f, 1);
    const pending = f.start(() =>
      rebindWorkspaceVaultReference(f.db, {
        workspaceId,
        referenceId,
        backendKind: 'encrypted-file',
        backendLocator: 'synthetic-stale-binding',
        currentVersion: 1,
        now: () => '2026-08-08T00:01:00.000Z',
      })
    );
    await reached(f, pending);
    expect(f.submissions()).toBe(1);
    f.fixtureSql(
      `UPDATE vault_references SET status = 'active', backend_locator = ?,
        current_version = 2, updated_at = ? WHERE reference_id = ?`
    ).run('synthetic-current-binding', '2026-08-08T00:02:00.000Z', referenceId);
    const current = getVaultReference(f.db, referenceId);
    expect(current).toMatchObject({
      status: 'active',
      backendLocator: 'synthetic-current-binding',
      currentVersion: 2,
    });
    releaseNative(f.gate);
    expect(await pending.result).toMatchObject({
      ok: false,
      error: { message: `Workspace vault reference is not unbound: ${referenceId}` },
    });
    expect(getVaultReference(f.db, referenceId)).toEqual(current);
    expect(f.submissions()).toBe(1);
  });
});

// Core Storage owns these durable metadata transitions; this fixture claims no physical removal.
describe('Vault native binding withdrawal currentness', () => {
  // Vault credential injection (§6.3): a retained timestamp is readable, not evidence of erasure.
  it('keeps a historical exposure clock without treating revocation as containment (M7)', async () => {
    const f = await fixture();
    await createVaultReference(f.db, { ...createInput(), ownerScope: 'workspace', workspaceId });
    const grant = await createVaultGrant(f.db, {
      grantId: 'grant_00000000-0000-7a76-a462-96e7448d3d9c',
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      allowedInjectionPaths: ['runtime-file'],
      lifetime: 'workspace',
      now: () => clock,
    });
    const plan = await createVaultInjectionPlan(f.db, {
      planId: 'plan_historical_exposure',
      grantId: grant.grantId,
      injectionVisibility: 'runtime-file',
      targetPath: '/sandbox/synthetic-exposure',
      expirationBehavior: 'Deny expired use.',
      revocationBehavior: 'Close the affected binding.',
      redactionRule: 'Exclude material.',
      backendCapabilityRequirement: 'runtime-file',
      now: () => clock,
    });
    const receipt = await createVaultInjectionReceipt(f.db, {
      receiptId: 'receipt_historical_exposure',
      planId: plan.planId,
      grantId: grant.grantId,
      agentSessionId: 'as_00000000-0000-7a76-a462-96e7448d3d9c',
      backendSummary: 'Synthetic historical delivery.',
      injectedAt: clock,
      revocationStatus: 'active',
    });
    expect(receipt.exposureEndedAt).toBeNull();
    const retainedClock = '2026-08-08T00:05:00.000Z';
    f.fixtureSql(`UPDATE vault_injection_receipts SET exposure_class='guest-direct-bytes',
        exposure_ended_at=? WHERE receipt_id=?`).run(retainedClock, receipt.receiptId);
    await getControlStoreWorkerClient().vault(f.db, 'grant-revoke', { grantId: grant.grantId });
    expect(getVaultInjectionReceipt(f.db, receipt.receiptId)).toMatchObject({
      exposureClass: 'guest-direct-bytes',
      exposureEndedAt: retainedClock,
      revocationStatus: 'stale-session',
    });
  });

  it('releases only the acknowledged direct receipt, without revoking the shared grant', async () => {
    const f = await fixture();
    await openAdmittedTestNanoHost(f.db);
    await createVaultReference(f.db, { ...createInput(), ownerScope: 'workspace', workspaceId });
    const grant = await createVaultGrant(f.db, {
      grantId: 'grant_00000000-0000-7a76-a462-96e7448d3d9c',
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      allowedInjectionPaths: ['runtime-file'],
      lifetime: 'workspace',
      now: () => clock,
    });
    const plan = await createVaultInjectionPlan(f.db, {
      planId: 'plan_native_exposure_end',
      grantId: grant.grantId,
      injectionVisibility: 'runtime-file',
      targetPath: '/sandbox/synthetic-exposure',
      expirationBehavior: 'Deny expired use.',
      revocationBehavior: 'Close the affected binding.',
      redactionRule: 'Exclude material.',
      backendCapabilityRequirement: 'runtime-file',
      now: () => clock,
    });
    for (const suffix of ['c', 'd']) {
      const receipt = await createVaultInjectionReceipt(f.db, {
        receiptId: `receipt_native_exposure_${suffix}`,
        planId: plan.planId,
        grantId: grant.grantId,
        agentSessionId: `as_00000000-0000-7a76-a462-96e7448d3d9${suffix}`,
        backendSummary: 'Synthetic acknowledged file delivery.',
        injectedAt: clock,
        revocationStatus: 'active',
      });
      // Model an already accepted delivery; this test owns exposure-end proof verification.
      f.fixtureSql(`UPDATE vault_injection_receipts SET attempt_id=?,
        exposure_class='guest-direct-bytes' WHERE receipt_id=?`).run(
        `attempt_00000000-0000-7a76-a462-96e7448d3d9${suffix}`,
        receipt.receiptId
      );
    }
    const [a, b] = listVaultInjectionReceipts(f.db);
    if (!a || !b) throw new Error('The two direct exposure receipts were not admitted.');

    const incarnationId = testEntityId('sbxi', 'vault-withdraw-x');
    const sandboxId = nanoHostSandboxId(incarnationId);
    const epoch = testEntityId('hepoch', 'vault-withdraw-epoch');
    const bindingRef = `sandbox-binding:${incarnationId}`;
    const pkgId = 'pkg_vault_withdraw_a';
    const backendSessionId = nanoHostBackendSessionId(incarnationId, pkgId);
    const mountAddress = sha256Hex('mount:a');
    const priorHash = sha256Hex(a.receiptId);
    const attachmentGeneration = 1;
    const withdrawEndedAt = '2026-08-08T00:05:00.000Z';
    const withdrawEndNs = BigInt(Date.parse(withdrawEndedAt)) * 1_000_000n;
    const withdrawStartNs = BigInt(Date.parse(clock)) * 1_000_000n;
    mutateAdmittedTestNanoHost(f.db, (sqlite) => {
      sqlite
        .prepare(`INSERT INTO worker_backend_sessions
          (attempt_id, workspace_id, thread_id, turn_id, agent_session_id, package_snapshot_id,
           backend_kind, backend_session_id, runtime_target_id, deployment_id, origin_physical_epoch,
           sandbox_binding_ref, staging_directory_ref, transient_provider_instance_id,
           workspace_handoff_state, state,
           backend_lineage_json, original_placement_json, created_at, updated_at, schema_version)
          VALUES (?, ?, ?, ?, ?, ?, 'openshell', ?, 'target_local', 'dep_local', ?, ?, 'staging', 'prov',
                  'complete', 'materialized', '{"imageRef":"openkit/worker:test"}', ?, ?, ?, 1)`)
        .run(
          a.attemptId,
          workspaceId,
          DEMO_THREAD_ID,
          testEntityId('tu', 'vault-withdraw-a'),
          a.agentSessionId,
          pkgId,
          backendSessionId,
          epoch,
          bindingRef,
          JSON.stringify({
            schemaVersion: 1,
            dbGeneration: 1,
            sandboxId,
            incarnationId,
            hostId: 'target_local',
            deploymentId: 'dep_local',
            targetId: 'target_local',
            hostStoreId: 'a'.repeat(64),
            originalEpoch: epoch,
            attachment: {
              kind: 'attached',
              volumeId: 'vol_1',
              volumeGeneration: attachmentGeneration,
              storageRef: 'storage_1',
              attachmentGeneration,
            },
          }),
          clock,
          clock
        );
    });
    const body = Buffer.from([0]);
    const withdrawInput = {
      incarnationId,
      attachmentGeneration,
      entryKind: 'file',
      relativePath: `${mountAddress}/${priorHash}/${sha256Hex(`${a.receiptId}:${mountAddress}:withdraw`)}`,
      sandboxId,
      slot: 'runtime-credential-replace',
      body,
      byteLength: 1,
      executable: false,
      sha256: `sha256:${sha256Hex(body)}`,
    };
    const requestId = createNanoHostEffectRequest(
      { backendSessionId, packageSnapshotId: pkgId },
      a.attemptId!,
      'reference.import',
      withdrawInput
    ).requestId!;
    const rootSpan = {
      traceId: '1'.repeat(32),
      spanId: '1'.repeat(16),
      flags: 0,
      name: 'nanohost.idle-cleanup',
      kind: 'INTERNAL' as const,
      startTimeUnixNano: withdrawStartNs,
      endTimeUnixNano: null,
      status: { code: 'UNSET' as const },
      attributes: [],
      droppedAttributesCount: 0,
      events: [],
      droppedEventsCount: 0,
      links: [],
      droppedLinksCount: 0,
      instrumentationScope: { name: 'test', attributes: [], droppedAttributesCount: 0 },
      resource: { attributes: [], droppedAttributesCount: 0 },
    };
    const stepSpan = {
      ...rootSpan,
      spanId: '2'.repeat(16),
      parentSpanId: rootSpan.spanId,
      name: 'reference.import',
    };
    const stepRef = {
      execution: { owner: { kind: 'server' as const }, executionId: `idle-cleanup:${requestId}` },
      stepId: `effect:${requestId}`,
    };
    f.db.sqlite.transaction(() => {
      writeExecutionJournalIntent(f.db, {
        execution: {
          ref: stepRef.execution,
          definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
          workId: requestId,
          fingerprint: commandInputHash({ requestId }),
          exclusionRefs: [bindingRef, epoch],
          span: rootSpan,
        },
        stepId: stepRef.stepId,
        parentStepId: null,
        parent: null,
        inspectedStep: null,
        control: {
          definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
          kind: 'inspect-cleanup',
          target: { backendKind: 'openshell', targetId: 'target_local', allocationRef: bindingRef },
          workId: requestId,
          operationId: requestId,
          attemptId: a.attemptId!,
          invocationId: randomUUID(),
          actor: { kind: 'user', id: ensureLocalUser(f.db) },
          inputRefs: [
            pkgId,
            a.agentSessionId!,
            bindingRef,
            bindingRef,
            epoch,
            commandInputHash(withdrawInput),
          ],
          outputRefs: [],
          fingerprint: commandInputHash({ requestId }),
          permittingDecisionRef: null,
          authorityRefs: [pkgId, bindingRef, bindingRef, epoch],
          retryDeclarationRef: null,
          retryPermitted: false,
          deadlineUnixNano: withdrawEndNs + 60_000_000_000n,
          physicalFenceRefs: [epoch],
        },
        carriage: { operation: 'reference.import', requestId, sequence: null, bindingRef },
        span: stepSpan,
      });
      settleExecutionJournalStep(f.db, {
        ref: stepRef,
        expectedExecutionRevision: readExecutionJournalRoot(f.db, stepRef.execution).revision,
        state: 'completed',
        outputRefs: [],
        exclusionRefs: [],
        nextPhase: 'closed',
        terminalCause: 'completed',
        span: { ...stepSpan, endTimeUnixNano: withdrawEndNs, status: { code: 'OK' } },
      });
    })();

    const client = getControlStoreWorkerClient();
    const endInput = {
      receiptId: a.receiptId,
      agentSessionId: a.agentSessionId!,
      proof: {
        kind: 'warm-mount-withdraw' as const,
        creatorAttemptId: a.attemptId!,
        requestId,
        mountAddress,
        priorHash,
        attachmentGeneration,
      },
    };
    await expect(
      client.vault(f.db, 'receipt-exposure-end', {
        ...endInput,
        agentSessionId: b.agentSessionId!,
      })
    ).rejects.toThrow();
    await expect(
      client.vault(f.db, 'receipt-exposure-end', {
        ...endInput,
        receiptId: b.receiptId,
        agentSessionId: b.agentSessionId!,
      })
    ).rejects.toThrow();
    expect(listVaultInjectionReceipts(f.db)).toEqual([a, b]);
    await client.vault(f.db, 'receipt-exposure-end', endInput);
    await client.vault(f.db, 'receipt-exposure-end', endInput);
    expect(getVaultGrant(f.db, grant.grantId)).toEqual(grant);
    expect(listVaultInjectionReceipts(f.db)).toEqual([
      { ...a, exposureEndedAt: withdrawEndedAt },
      b,
    ]);

    await client.vault(f.db, 'grant-revoke', { grantId: grant.grantId });
    expect(listVaultInjectionReceipts(f.db)).toEqual([
      { ...a, exposureEndedAt: withdrawEndedAt, revocationStatus: 'revoked' },
      { ...b, revocationStatus: 'stale-session' },
    ]);
  });

  it('W-F7 ends direct exposures only on exact stored sink proofs across all §6.3 classes', async () => {
    const f = await fixture();
    await openAdmittedTestNanoHost(f.db);
    const store = await createDemoStore({ dataRoot: f.db.dataRoot, coreDb: f.db });
    const wsId = DEMO_WORKSPACE_ID;
    const userId = ensureLocalUser(f.db);
    recordWorkspaceOwnerMembership({ coreDb: f.db, workspaceId: wsId, ownerUserId: userId });
    const wsDb = openWorkspaceDb(f.db.dataRoot, wsId);
    const client = getControlStoreWorkerClient();
    try {
      await createVaultReference(f.db, {
        ...createInput(),
        ownerScope: 'workspace',
        workspaceId: wsId,
      });
      const grant = await createVaultGrant(f.db, {
        grantId: testEntityId('grant', 'wf7-shared'),
        vaultReferenceId: referenceId,
        ownerScope: 'workspace',
        workspaceId: wsId,
        allowedInjectionPaths: ['runtime-env', 'runtime-file', 'gateway-only'],
        lifetime: 'workspace',
        now: () => clock,
      });
      const envPlan = await createVaultInjectionPlan(f.db, {
        planId: 'plan_wf7_env',
        grantId: grant.grantId,
        injectionVisibility: 'runtime-env',
        targetEnvVarName: 'WF7_TOKEN',
        expirationBehavior: 'Deny expired.',
        revocationBehavior: 'Close.',
        redactionRule: 'Exclude.',
        backendCapabilityRequirement: 'runtime-env',
        now: () => clock,
      });
      const mediatedPlan = await createVaultInjectionPlan(f.db, {
        planId: 'plan_wf7_mediated',
        grantId: grant.grantId,
        injectionVisibility: 'gateway-only',
        expirationBehavior: 'Deny expired.',
        revocationBehavior: 'Fence.',
        redactionRule: 'Exclude.',
        backendCapabilityRequirement: 'gateway-only',
        now: () => clock,
      });

      const incarnationX = testEntityId('sbxi', 'wf7-incarnation-x');
      const sandboxIdX = nanoHostSandboxId(incarnationX);
      const epoch = testEntityId('hepoch', 'wf7-epoch-1');
      const bindingRefX = `sandbox-binding:${incarnationX}`;
      const harnessId = 'hrn_wf7_harness';
      const harnessBindingRef = `harness-binding:${harnessId}`;
      const sessionA = testEntityId('as', 'wf7-session-a');
      const sessionB = testEntityId('as', 'wf7-session-b');
      const turnA = testEntityId('tu', 'wf7-turn-a');
      const turnA2 = testEntityId('tu', 'wf7-turn-a2');
      const turnB = testEntityId('tu', 'wf7-turn-b');
      const attemptA = testEntityId('attempt', 'wf7-attempt-a');
      const attemptA2 = testEntityId('attempt', 'wf7-attempt-a2');
      const attemptB = testEntityId('attempt', 'wf7-attempt-b');
      const workSlotA = `slot_${DEMO_THREAD_ID}`;
      const workSlotB = `slot_${testEntityId('th', 'wf7-thread-b')}`;
      const threadB = testEntityId('th', 'wf7-thread-b');

      const basePkg = await recordTestAgentEnvironmentPackage(wsDb, {
        coreDb: f.db,
        suffix: 'wf7_base',
        triggerActor: { kind: 'user', id: userId },
        threadId: DEMO_THREAD_ID,
        workspaceInputIds: [],
      });
      const buildAep = (opts: {
        snapshotId: string;
        threadId: string;
        turnId: string;
        agentSessionId: string;
        workSlotRef: string;
        targetPath: string;
      }) => {
        const ext = (basePkg.extensions.openkit ?? {}) as Record<string, unknown>;
        const patched = {
          ...basePkg,
          snapshotId: opts.snapshotId,
          scope: {
            ...basePkg.scope,
            threadId: opts.threadId,
            turnId: opts.turnId,
            agentSessionId: opts.agentSessionId,
          },
          credentials: {
            ...basePkg.credentials,
            declarations: [
              {
                id: 'cred_file',
                vaultGrantId: grant.grantId,
                visibility: 'runtime-file' as const,
                targetPath: opts.targetPath,
              },
            ],
          },
          extensions: {
            ...basePkg.extensions,
            openkit: {
              ...ext,
              workerStorage: {
                ...((ext.workerStorage as Record<string, unknown>) ?? {}),
                workSlotRef: opts.workSlotRef,
              },
            },
          },
        };
        recordAgentEnvironmentPackageSnapshot(wsDb, {
          environmentPackage: patched,
          createdAt: clock,
        });
        return patched;
      };

      const aepA = buildAep({
        snapshotId: 'pkg_wf7_a',
        threadId: DEMO_THREAD_ID,
        turnId: turnA,
        agentSessionId: sessionA,
        workSlotRef: workSlotA,
        targetPath: '/sandbox/wf7.key',
      });
      const aepA2 = buildAep({
        snapshotId: 'pkg_wf7_a2',
        threadId: DEMO_THREAD_ID,
        turnId: turnA2,
        agentSessionId: sessionA,
        workSlotRef: workSlotA,
        targetPath: '/sandbox/wf7.key',
      });
      const aepB = buildAep({
        snapshotId: 'pkg_wf7_b',
        threadId: threadB,
        turnId: turnB,
        agentSessionId: sessionB,
        workSlotRef: workSlotB,
        targetPath: '/sandbox/wf7.key',
      });

      const filePlanA = await createVaultInjectionPlan(f.db, {
        planId: 'plan_wf7_file_a',
        grantId: grant.grantId,
        packageSnapshotId: aepA.snapshotId,
        injectionVisibility: 'runtime-file',
        targetPath: '/sandbox/wf7.key',
        expirationBehavior: 'Deny expired.',
        revocationBehavior: 'Close.',
        redactionRule: 'Exclude.',
        backendCapabilityRequirement: 'runtime-file',
        now: () => clock,
      });
      const filePlanA2 = await createVaultInjectionPlan(f.db, {
        planId: 'plan_wf7_file_a2',
        grantId: grant.grantId,
        packageSnapshotId: aepA2.snapshotId,
        injectionVisibility: 'runtime-file',
        targetPath: '/sandbox/wf7.key',
        expirationBehavior: 'Deny expired.',
        revocationBehavior: 'Close.',
        redactionRule: 'Exclude.',
        backendCapabilityRequirement: 'runtime-file',
        now: () => clock,
      });
      const filePlanB = await createVaultInjectionPlan(f.db, {
        planId: 'plan_wf7_file_b',
        grantId: grant.grantId,
        packageSnapshotId: aepB.snapshotId,
        injectionVisibility: 'runtime-file',
        targetPath: '/sandbox/wf7.key',
        expirationBehavior: 'Deny expired.',
        revocationBehavior: 'Close.',
        redactionRule: 'Exclude.',
        backendCapabilityRequirement: 'runtime-file',
        now: () => clock,
      });

      const seedReceipt = async (
        receiptId: string,
        planId: string,
        agentSessionId: string,
        attemptId: string,
        exposureClass: 'guest-direct-bytes' | 'mediated-handle'
      ) => {
        await createVaultInjectionReceipt(f.db, {
          receiptId,
          planId,
          grantId: grant.grantId,
          agentSessionId,
          backendSummary: 'WF7 fixture receipt.',
          injectedAt: clock,
          revocationStatus: 'active',
        });
        f.fixtureSql(
          'UPDATE vault_injection_receipts SET attempt_id=?, exposure_class=? WHERE receipt_id=?'
        ).run(attemptId, exposureClass, receiptId);
        return getVaultInjectionReceipt(f.db, receiptId)!;
      };

      const envReceiptA = await seedReceipt(
        'rec_wf7_env_a',
        envPlan.planId,
        sessionA,
        attemptA,
        'guest-direct-bytes'
      );
      const fileReceiptA = await seedReceipt(
        'rec_wf7_file_a',
        filePlanA.planId,
        sessionA,
        attemptA,
        'guest-direct-bytes'
      );
      const fileReceiptA2 = await seedReceipt(
        'rec_wf7_file_a2',
        filePlanA2.planId,
        sessionA,
        attemptA2,
        'guest-direct-bytes'
      );
      const fileReceiptB = await seedReceipt(
        'rec_wf7_file_b',
        filePlanB.planId,
        sessionB,
        attemptB,
        'guest-direct-bytes'
      );
      const fileReceiptBForeign = await seedReceipt(
        'rec_wf7_file_b_foreign',
        filePlanB.planId,
        sessionB,
        attemptB,
        'guest-direct-bytes'
      );
      const mediatedReceiptA = await seedReceipt(
        'rec_wf7_mediated_a',
        mediatedPlan.planId,
        sessionA,
        attemptA,
        'mediated-handle'
      );
      const mediatedReceipt = await seedReceipt(
        'rec_wf7_mediated',
        mediatedPlan.planId,
        sessionB,
        attemptB,
        'mediated-handle'
      );

      const seedAttempt = (
        queueId: string,
        attId: string,
        tId: string,
        thId: string,
        asId: string,
        snapId: string
      ) => {
        const entry = createSchedulerAdmissionEntry(f.db, {
          backendId: 'nanohost',
          queueEntryId: queueId,
          requestId: `req-${queueId}`,
          requestedAgentId: 'agent-1',
          workspaceId: wsId,
          threadId: thId,
          turnId: tId,
          inputRef: schedulerFixtureInput(wsId, tId, queueId),
          triggerActor: { kind: 'user', id: userId },
          now: () => clock,
        });
        recordTestExecutionAttempt(f.db, {
          entry,
          attemptId: attId,
          agentSessionId: asId,
          inputRef: snapId,
          bindingRef: bindingRefX,
          operationId: `op_${attId}`,
          now: () => clock,
        });
        // Clear synthetic exclusion so sibling fixture attempts can coexist in Core DB.
        f.fixtureSql("UPDATE control_executions SET exclusion_refs_json='[]'").run();
      };
      seedAttempt('q_wf7_a', attemptA, turnA, DEMO_THREAD_ID, sessionA, aepA.snapshotId);
      const closingA = markSchedulerExecutionAttemptClosing(f.db, {
        attemptId: attemptA,
        cause: 'completed',
        now: () => clock,
      });
      closeSchedulerExecutionAttemptWithFence(f.db, {
        correlation: schedulerExecutionCorrelation(closingA),
        proof: {
          terminalHandoff: true,
          output: true,
          evidence: true,
          outsideWorkspaceCollection: true,
          integrationDrain: true,
          routesRevoked: true,
        },
        fenceRef: `sha256:${sha256Hex('wf7-fence-a')}`,
        now: () => clock,
      });
      seedAttempt('q_wf7_a2', attemptA2, turnA2, DEMO_THREAD_ID, sessionA, aepA2.snapshotId);
      seedAttempt('q_wf7_b', attemptB, turnB, threadB, sessionB, aepB.snapshotId);

      // 1) Warm env close (positive + negative controls + refuses runtime-file + refuses mediated-handle)
      const closeAt = '2026-08-08T00:04:00.000Z';
      const closeOpId = sha256Hex('op_wf7_close_a');
      const closeCmd = JSON.stringify({
        agentSessionId: sessionA,
        agentSessionRuntimeBindingId: 'asrb_wf7_a',
      });
      const closeOriginal = {
        body: { privateState: 'absent', state: 'closed' },
        disposition: 'succeeded',
        harnessInstanceId: harnessId,
        operationId: closeOpId,
        schemaVersion: 2,
        sequence: 1,
      };
      const closeResultJson = JSON.stringify({
        ...closeOriginal,
        consumerContext: { threadId: DEMO_THREAD_ID, workspaceId: wsId },
      });
      const closeRowFp = sha256Hex(closeResultJson);
      const closeConsumptionFp = sha256Hex(JSON.stringify(closeOriginal));
      mutateAdmittedTestNanoHost(f.db, (sqlite) => {
        sqlite
          .prepare(`INSERT INTO worker_backend_sessions
            (attempt_id, workspace_id, thread_id, turn_id, agent_session_id, package_snapshot_id,
             backend_kind, backend_session_id, runtime_target_id, deployment_id, origin_physical_epoch,
             sandbox_binding_ref, staging_directory_ref, transient_provider_instance_id,
             workspace_handoff_state, state,
             backend_lineage_json, created_at, updated_at, schema_version)
            VALUES (?, ?, ?, ?, ?, ?, 'openshell', ?, 'target_local', 'dep_local', ?, ?, 'staging_a', 'prov_a',
                    'complete', 'materialized', '{"imageRef":"openkit/worker:test"}', ?, ?, 1)`)
          .run(
            attemptA,
            wsId,
            DEMO_THREAD_ID,
            turnA,
            sessionA,
            aepA.snapshotId,
            nanoHostBackendSessionId(incarnationX, aepA.snapshotId),
            epoch,
            bindingRefX,
            clock,
            clock
          );
        sqlite
          .prepare(`INSERT INTO worker_backend_sessions
            (attempt_id, workspace_id, thread_id, turn_id, agent_session_id, package_snapshot_id,
             backend_kind, backend_session_id, runtime_target_id, deployment_id, origin_physical_epoch,
             sandbox_binding_ref, staging_directory_ref, transient_provider_instance_id,
             workspace_handoff_state, state,
             backend_lineage_json, created_at, updated_at, schema_version)
            VALUES (?, ?, ?, ?, ?, ?, 'openshell', ?, 'target_local', 'dep_local', ?, ?, 'staging_b', 'prov_b',
                    'complete', 'materialized', '{"imageRef":"openkit/worker:test"}', ?, ?, 1)`)
          .run(
            attemptB,
            wsId,
            threadB,
            turnB,
            sessionB,
            aepB.snapshotId,
            nanoHostBackendSessionId(incarnationX, aepB.snapshotId),
            epoch,
            bindingRefX,
            clock,
            clock
          );
        sqlite
          .prepare(`INSERT INTO nanohost_runtime_targets
            (target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
             ready, fresh_empty, physical_epoch, observed_at, slot_count)
            VALUES ('target_local', 'id_local', 'dep_local', 1, 1, 1, 1, ?, ?, 1)`)
          .run(epoch, clock);
        sqlite
          .prepare(`INSERT INTO sandbox_runtime_records
            (sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
             sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest,
             environment_class, max_open_sessions, max_harnesses, max_active_turns,
             lifecycle_state, health_state, drain_state, cleanup_state, created_at, updated_at)
            VALUES (?, 'target_local', ?, ?, 'sib_wf7', 'sck_wf7', 'sha256:img', 'standard',
                    8, 2, 1, 'open', 'ready', 'accepting', 'clean', ?, ?)`)
          .run(incarnationX, epoch, bindingRefX, clock, clock);
        sqlite
          .prepare(`INSERT INTO harness_instance_records
            (harness_instance_id, harness_binding_ref, sandbox_runtime_id, harness_compatibility_key,
             runtime_family, adapter_id, adapter_version, protocol_version, capabilities_json,
             max_open_sessions, max_active_turns, open_session_count, active_turn_count,
             lifecycle_state, drain_state, next_sequence, operation_state, operation_id,
             operation_sequence, operation, command_body_json, command_fingerprint,
             result_json, result_fingerprint, created_at, updated_at, schema_version)
            VALUES (?, ?, ?, 'hk', 'codex', 'codex', '1', 1, '[]', 8, 1, 0, 0,
                    'ready', 'accepting', 2, 'settled', ?, 1, 'session.close', ?, ?, ?, ?, ?, ?, 1)`)
          .run(
            harnessId,
            harnessBindingRef,
            incarnationX,
            closeOpId,
            closeCmd,
            sha256Hex(closeCmd),
            closeResultJson,
            closeRowFp,
            clock,
            closeAt
          );
      });
      // Missing consumption must fail before recordCoreHarnessConsumption runs.
      const warmEnvProof = {
        kind: 'warm-env-close' as const,
        harnessInstanceId: harnessId,
        operationId: closeOpId,
        sequence: 1,
        completedAt: closeAt,
      };
      await expect(
        client.vault(f.db, 'receipt-exposure-end', {
          receiptId: envReceiptA.receiptId,
          agentSessionId: sessionA,
          proof: warmEnvProof,
        })
      ).rejects.toThrow();
      f.db.sqlite.transaction(() => {
        recordCoreHarnessConsumption(
          f.db,
          {
            harnessBindingRef,
            operationId: closeOpId,
            sequence: 1,
            resultFingerprint: closeConsumptionFp,
          },
          JSON.stringify({
            agentSessionId: sessionA,
            agentSessionRuntimeBindingId: 'asrb_wf7_a',
            threadId: DEMO_THREAD_ID,
            workspaceId: wsId,
          }),
          closeAt
        );
      })();
      // Warm env close MUST NOT end a runtime-file receipt or a mediated-handle receipt.
      await expect(
        client.vault(f.db, 'receipt-exposure-end', {
          receiptId: fileReceiptA.receiptId,
          agentSessionId: sessionA,
          proof: warmEnvProof,
        })
      ).rejects.toThrow();
      await expect(
        client.vault(f.db, 'receipt-exposure-end', {
          receiptId: mediatedReceipt.receiptId,
          agentSessionId: sessionB,
          proof: warmEnvProof,
        })
      ).rejects.toThrow();
      await client.vault(f.db, 'receipt-exposure-end', {
        receiptId: envReceiptA.receiptId,
        agentSessionId: sessionA,
        proof: warmEnvProof,
      });
      expect(getVaultInjectionReceipt(f.db, envReceiptA.receiptId)?.exposureEndedAt).toBe(closeAt);
      // Mediated receipt on closed attemptA ended at attemptA's closing fence; open attemptB stays null.
      expect(getVaultInjectionReceipt(f.db, mediatedReceiptA.receiptId)?.exposureEndedAt).toBe(
        clock
      );
      expect(getVaultInjectionReceipt(f.db, mediatedReceipt.receiptId)?.exposureEndedAt).toBeNull();

      // 2) Warm mount overwrite by successor B (and negative controls)
      const mountAddress = sha256Hex('wf7:mount:a');
      const overwriteAt = '2026-08-08T00:06:00.000Z';
      const overwriteEndNs = BigInt(Date.parse(overwriteAt)) * 1_000_000n;
      const startNs = BigInt(Date.parse(clock)) * 1_000_000n;
      const importReqB = createNanoHostEffectRequest(
        {
          backendSessionId: nanoHostBackendSessionId(incarnationX, aepB.snapshotId),
          packageSnapshotId: aepB.snapshotId,
        },
        attemptB,
        'reference.import',
        {
          incarnationId: incarnationX,
          attachmentGeneration: 1,
          entryKind: 'file',
          relativePath: `${mountAddress}/${sha256Hex(fileReceiptA.receiptId)}/${sha256Hex(fileReceiptB.receiptId)}`,
          sandboxId: sandboxIdX,
          slot: 'runtime-credential-replace',
          executable: false,
        }
      ).requestId!;
      const wsSpanRoot = {
        traceId: '3'.repeat(32),
        spanId: '3'.repeat(16),
        flags: 0,
        name: 'worker.turn',
        kind: 'INTERNAL' as const,
        startTimeUnixNano: startNs,
        endTimeUnixNano: null,
        status: { code: 'UNSET' as const },
        attributes: [],
        droppedAttributesCount: 0,
        events: [],
        droppedEventsCount: 0,
        links: [],
        droppedLinksCount: 0,
        instrumentationScope: { name: 'test', attributes: [], droppedAttributesCount: 0 },
        resource: { attributes: [], droppedAttributesCount: 0 },
      };
      const wsStepSpan = {
        ...wsSpanRoot,
        spanId: '4'.repeat(16),
        parentSpanId: wsSpanRoot.spanId,
        name: 'reference.import',
      };
      const importStepRef = {
        execution: {
          owner: { kind: 'workspace' as const, workspaceId: wsId },
          executionId: `turn:${turnB}`,
        },
        stepId: `import:${importReqB}`,
      };
      wsDb.sqlite.transaction(() => {
        writeExecutionJournalIntent(wsDb, {
          execution: {
            ref: importStepRef.execution,
            definitionVersion: WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
            workId: turnB,
            fingerprint: commandInputHash({ turnB }),
            exclusionRefs: [],
            span: wsSpanRoot,
          },
          stepId: importStepRef.stepId,
          parentStepId: null,
          parent: null,
          inspectedStep: null,
          control: {
            definitionVersion: WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
            kind: 'materialize',
            target: {
              backendKind: 'openshell',
              targetId: 'target_local',
              allocationRef: bindingRefX,
            },
            workId: turnB,
            operationId: importReqB,
            attemptId: attemptB,
            invocationId: randomUUID(),
            actor: { kind: 'user', id: userId },
            inputRefs: [],
            outputRefs: [],
            fingerprint: commandInputHash({ importReqB }),
            permittingDecisionRef: null,
            authorityRefs: [],
            retryDeclarationRef: null,
            retryPermitted: false,
            deadlineUnixNano: overwriteEndNs + 60_000_000_000n,
            physicalFenceRefs: [],
          },
          carriage: {
            operation: 'reference.import',
            requestId: importReqB,
            sequence: null,
            bindingRef: bindingRefX,
          },
          span: wsStepSpan,
        });
        settleExecutionJournalStep(wsDb, {
          ref: importStepRef,
          expectedExecutionRevision: readExecutionJournalRoot(wsDb, importStepRef.execution)
            .revision,
          state: 'completed',
          outputRefs: [],
          exclusionRefs: [],
          nextPhase: 'open',
          terminalCause: null,
          span: { ...wsStepSpan, endTimeUnixNano: overwriteEndNs, status: { code: 'OK' } },
        });
      })();

      // Foreign successor receipt refuses; exact successor overwrite succeeds.
      await expect(
        client.vault(f.db, 'receipt-exposure-end', {
          receiptId: fileReceiptA.receiptId,
          agentSessionId: sessionA,
          proof: {
            kind: 'warm-mount-overwrite',
            workspaceId: wsId,
            successorReceiptId: fileReceiptBForeign.receiptId,
            successorAttemptId: attemptB,
            mountAddress,
            priorHash: sha256Hex(fileReceiptA.receiptId),
            attachmentGeneration: 1,
          },
        })
      ).rejects.toThrow();
      await client.vault(f.db, 'receipt-exposure-end', {
        receiptId: fileReceiptA.receiptId,
        agentSessionId: sessionA,
        proof: {
          kind: 'warm-mount-overwrite',
          workspaceId: wsId,
          successorReceiptId: fileReceiptB.receiptId,
          successorAttemptId: attemptB,
          mountAddress,
          priorHash: sha256Hex(fileReceiptA.receiptId),
          attachmentGeneration: 1,
        },
      });
      expect(getVaultInjectionReceipt(f.db, fileReceiptA.receiptId)?.exposureEndedAt).toBe(
        overwriteAt
      );

      // 3) Cold physically retired X (member A + slot rollover refusal + pre-launch B exception!)
      const stopAt = '2026-08-08T00:08:00.000Z';
      const stopEndNs = BigInt(Date.parse(stopAt)) * 1_000_000n;
      const stopReqId = sha256Hex('wf7-idle-delete-x');
      const participantAId = testEntityId('sp', 'wf7-part-a');
      const retirementRef = {
        execution: {
          owner: { kind: 'workspace' as const, workspaceId: wsId },
          executionId: `turn:${turnA}`,
        },
        stepId: 'release:x',
      };
      const memberA = {
        participant_id: participantAId,
        original_launch_ref: attemptA,
        original_placement_ref: `worker_backend_sessions:${attemptA}`,
        attempt_id: attemptA,
        role: 'creator',
        thread_id: DEMO_THREAD_ID,
        turn_id: turnA,
        agent_session_id: sessionA,
        work_slot_ref: workSlotA,
        agent_session_runtime_binding_id: 'asrb_wf7_a',
        disposition: 'disposed',
      };
      const coverOriginal = {
        retirementRef,
        expectedRevision: 1,
        closedIngressDigest: `sha256:${sha256Hex('closed-ingress')}`,
        disposition: 'idle',
        releaseRevision: 2,
        memberDigests: { [participantAId]: commandInputHash(memberA) },
        proof: {
          attemptId: attemptA,
          createRequestId: sha256Hex('wf7-create-a'),
          placementDigest: `sha256:${sha256Hex('wf7-placement-a')}`,
          fenceRef: `sha256:${sha256Hex('wf7-fence-a')}`,
          claim: {
            participantId: participantAId,
            originalLaunchRef: attemptA,
            sandboxIncarnation: incarnationX,
            dbGeneration: 1,
          },
          membership: { membershipRevision: 1, originalMemberSet: [participantAId] },
          stop: {
            requestId: stopReqId,
            state: 'deleted',
            proofKind: 'exact',
            incarnationId: incarnationX,
            sandboxId: sandboxIdX,
            originPhysicalEpoch: epoch,
            observingPhysicalEpoch: epoch,
            writerObservation: {
              state: 'detached',
              storageRef: 'storage_wf7',
              scopeDigest: `sha256:${sha256Hex('scope')}`,
              attachmentGeneration: 1,
            },
          },
          observer: {
            targetId: 'target_local',
            identityId: 'id_local',
            deploymentId: 'dep_local',
            connectionGeneration: 1,
          },
        },
      };
      const physicalKeyX = commandInputHash({
        workspaceId: wsId,
        incarnationId: incarnationX,
        epoch,
        target: 'target_local',
        storageRef: 'storage_wf7',
        generation: 1,
      });
      const canonicalRetKey = JSON.stringify({
        execution: {
          executionId: retirementRef.execution.executionId,
          owner: { kind: 'workspace', workspaceId: wsId },
        },
        stepId: retirementRef.stepId,
      });
      mutateAdmittedTestNanoHost(f.db, (sqlite) => {
        const ins = sqlite.prepare(
          'INSERT INTO worker_retirement_coverage (retirement_ref, member_key, physical_key, record_json, schema_version) VALUES (?, ?, ?, ?, 1)'
        );
        ins.run(canonicalRetKey, 'original', physicalKeyX, JSON.stringify(coverOriginal));
        ins.run(
          canonicalRetKey,
          `participant:${participantAId}`,
          physicalKeyX,
          JSON.stringify(memberA)
        );
      });
      // Seed the completed Core idle sandbox.delete step for stopReqId.
      const stopRef = {
        execution: { owner: { kind: 'server' as const }, executionId: `idle-cleanup:${stopReqId}` },
        stepId: `effect:${stopReqId}`,
      };
      const stopRootSpan = {
        ...wsSpanRoot,
        traceId: '5'.repeat(32),
        spanId: '5'.repeat(16),
        name: 'nanohost.idle-cleanup',
      };
      const stopStepSpan = {
        ...stopRootSpan,
        spanId: '6'.repeat(16),
        parentSpanId: stopRootSpan.spanId,
        name: 'sandbox.delete',
      };
      f.db.sqlite.transaction(() => {
        writeExecutionJournalIntent(f.db, {
          execution: {
            ref: stopRef.execution,
            definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
            workId: stopReqId,
            fingerprint: commandInputHash({ stopReqId }),
            exclusionRefs: [],
            span: stopRootSpan,
          },
          stepId: stopRef.stepId,
          parentStepId: null,
          parent: null,
          inspectedStep: null,
          control: {
            definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
            kind: 'release',
            target: {
              backendKind: 'openshell',
              targetId: 'target_local',
              allocationRef: bindingRefX,
            },
            workId: stopReqId,
            operationId: stopReqId,
            attemptId: attemptA,
            invocationId: randomUUID(),
            actor: { kind: 'user', id: userId },
            inputRefs: [],
            outputRefs: [],
            fingerprint: commandInputHash({ stopReqId }),
            permittingDecisionRef: null,
            authorityRefs: [],
            retryDeclarationRef: null,
            retryPermitted: false,
            deadlineUnixNano: stopEndNs + 60_000_000_000n,
            physicalFenceRefs: [epoch],
          },
          carriage: {
            operation: 'sandbox.delete',
            requestId: stopReqId,
            sequence: null,
            bindingRef: bindingRefX,
          },
          span: stopStepSpan,
        });
        settleExecutionJournalStep(f.db, {
          ref: stopRef,
          expectedExecutionRevision: readExecutionJournalRoot(f.db, stopRef.execution).revision,
          state: 'completed',
          outputRefs: [],
          exclusionRefs: [],
          nextPhase: 'closed',
          terminalCause: 'completed',
          span: { ...stopStepSpan, endTimeUnixNano: stopEndNs, status: { code: 'OK' } },
        });
      })();

      // Cold member A (fresh file receipt for A on cold-retired X) succeeds:
      const coldReceiptA = await seedReceipt(
        'rec_wf7_cold_a',
        filePlanA.planId,
        sessionA,
        attemptA,
        'guest-direct-bytes'
      );
      await client.vault(f.db, 'receipt-exposure-end', {
        receiptId: coldReceiptA.receiptId,
        agentSessionId: sessionA,
        proof: { kind: 'cold-member-retirement', workspaceId: wsId, retirementRef },
      });
      expect(getVaultInjectionReceipt(f.db, coldReceiptA.receiptId)?.exposureEndedAt).toBe(stopAt);

      // Slot rollover negative: later attempt A2 sharing sessionA + workSlotA MUST NOT be ended by X's release record!
      await expect(
        client.vault(f.db, 'receipt-exposure-end', {
          receiptId: fileReceiptA2.receiptId,
          agentSessionId: sessionA,
          proof: { kind: 'cold-member-retirement', workspaceId: wsId, retirementRef },
        })
      ).rejects.toThrow();
      expect(getVaultInjectionReceipt(f.db, fileReceiptA2.receiptId)?.exposureEndedAt).toBeNull();

      // W-F7 RED TAKE-OUT: Pre-launch B (mounted import acknowledged, B never launched) MUST NOT end on A's member disposition!
      await expect(
        client.vault(f.db, 'receipt-exposure-end', {
          receiptId: fileReceiptB.receiptId,
          agentSessionId: sessionB,
          proof: { kind: 'cold-member-retirement', workspaceId: wsId, retirementRef },
        })
      ).rejects.toThrow();
      expect(getVaultInjectionReceipt(f.db, fileReceiptB.receiptId)?.exposureEndedAt).toBeNull();

      // Foreign receipt for B (no matching completed Workspace import) MUST FAIL prelaunch-import-retirement!
      await expect(
        client.vault(f.db, 'receipt-exposure-end', {
          receiptId: fileReceiptBForeign.receiptId,
          agentSessionId: sessionB,
          proof: {
            kind: 'prelaunch-import-retirement',
            workspaceId: wsId,
            retirementRef,
            mountAddress,
            priorHash: sha256Hex(fileReceiptA.receiptId),
          },
        })
      ).rejects.toThrow();

      // Exact pre-launch B (B's acknowledged import bound to X/G + X/G physical stop + B's own Vault receipt) SUCCEEDS!
      await client.vault(f.db, 'receipt-exposure-end', {
        receiptId: fileReceiptB.receiptId,
        agentSessionId: sessionB,
        proof: {
          kind: 'prelaunch-import-retirement',
          workspaceId: wsId,
          retirementRef,
          mountAddress,
          priorHash: sha256Hex(fileReceiptA.receiptId),
        },
      });
      expect(getVaultInjectionReceipt(f.db, fileReceiptB.receiptId)?.exposureEndedAt).toBe(stopAt);
      expect(
        getVaultInjectionReceipt(f.db, fileReceiptBForeign.receiptId)?.exposureEndedAt
      ).toBeNull();

      // Mediated handle ends only on its own grant/attempt fence.
      await client.vault(f.db, 'grant-revoke', { grantId: grant.grantId });
      expect(getVaultInjectionReceipt(f.db, mediatedReceipt.receiptId)?.exposureEndedAt).toEqual(
        expect.any(String)
      );
      expect(getVaultInjectionReceipt(f.db, fileReceiptA2.receiptId)?.exposureEndedAt).toBeNull();
    } finally {
      wsDb.sqlite.close();
      await store.dispose?.();
    }
  });

  it.each(['unchanged', 'requester-disabled', 'competing-receipt'] as const)(
    'decides the original requester and unique active receipt after FIFO predecessors (%s)',
    async (change) => {
      const f = await fixture();
      const userId = ensureLocalUser(f.db);
      recordWorkspaceOwnerMembership({ coreDb: f.db, workspaceId, ownerUserId: userId });
      await createVaultReference(f.db, {
        ...createInput(),
        ownerScope: 'workspace',
        workspaceId,
      });
      const grant = await createVaultGrant(f.db, {
        grantId: 'grant_00000000-0000-7a76-a462-96e7448d3d9c',
        vaultReferenceId: referenceId,
        ownerScope: 'workspace',
        workspaceId,
        allowedInjectionPaths: ['runtime-file'],
        lifetime: 'workspace',
        now: () => clock,
      });
      const plan = await createVaultInjectionPlan(f.db, {
        planId: 'plan_native_withdraw',
        grantId: grant.grantId,
        injectionVisibility: 'runtime-file',
        targetPath: '/sandbox/synthetic-withdrawal',
        expirationBehavior: 'Deny expired use.',
        revocationBehavior: 'Close the affected binding.',
        redactionRule: 'Exclude material.',
        backendCapabilityRequirement: 'runtime-file',
        now: () => clock,
      });
      const receiptInput = {
        receiptId: 'receipt_native_withdraw',
        planId: plan.planId,
        grantId: grant.grantId,
        agentSessionId: 'as_00000000-0000-7a76-a462-96e7448d3d9c',
        backendSummary: 'Synthetic completed delivery metadata.',
        injectedAt: clock,
        revocationStatus: 'active' as const,
      };
      const receipt = await createVaultInjectionReceipt(f.db, receiptInput);
      const requester = {
        kind: 'public' as const,
        actor: { kind: 'local' as const, userId },
        actorRef: { kind: 'user' as const, id: userId },
      };
      // The real requester owner produces the captured revision before any competing mutation.
      const coreAuthority = {
        workspaceId,
        requester,
        revision: policyDigest(
          readVaultRequesterAuthority(f.db, workspaceId, requester, 'vault.use', true)
        ),
      };
      arm(f, 1);
      const predecessor =
        change === 'competing-receipt'
          ? f.start(() =>
              createVaultInjectionReceipt(f.db, {
                ...receiptInput,
                receiptId: 'receipt_native_competing',
              })
            )
          : undefined;
      if (predecessor) await reached(f, predecessor);
      const withdrawal = f.start(() =>
        getControlStoreWorkerClient().vault(f.db, 'binding-revoke-withdraw', {
          receiptId: receipt.receiptId,
          planId: plan.planId,
          agentSessionId: receiptInput.agentSessionId,
          plan,
          coreAuthority,
        })
      );
      if (predecessor) {
        // Posting behind an already held native request preserves the actual FIFO predecessor.
        await nextTurn();
        expect(withdrawal.settled()).toBe(false);
      } else {
        await reached(f, withdrawal);
        if (change === 'requester-disabled') {
          f.db.sqlite.transaction(() => {
            expect(disableCanonicalUser(f.db, userId)?.changed).toBe(true);
          })();
        }
      }
      releaseNative(f.gate);
      if (predecessor) expect(await predecessor.result).toMatchObject({ ok: true });
      const result = await withdrawal.result;
      if (change === 'unchanged') {
        expect(result).toEqual({ ok: true, value: null });
        expect(getVaultInjectionPlan(f.db, plan.planId)?.status).toBe('revoked');
        expect(listVaultInjectionReceipts(f.db)).toEqual([
          { ...receipt, revocationStatus: 'stale-session' },
        ]);
      } else {
        expect(result).toMatchObject({ ok: false, error: { commit: 'not-committed' } });
        expect(getVaultInjectionPlan(f.db, plan.planId)).toEqual(plan);
        expect(listVaultInjectionReceipts(f.db)).toHaveLength(
          change === 'competing-receipt' ? 2 : 1
        );
        expect(
          listVaultInjectionReceipts(f.db).every((row) => row.revocationStatus === 'active')
        ).toBe(true);
        expect(
          listVaultInjectionReceipts(f.db).find((row) => row.receiptId === receipt.receiptId)
        ).toEqual(receipt);
      }
    }
  );
});

it('joins Provider receipt generations at the actual sequential native decision', async () => {
  const f = await fixture();
  const localUserId = ensureLocalUser(f.db);
  const timestamp = new Date().toISOString();
  const store = await createDemoStore({ dataRoot: f.db.dataRoot });
  recordWorkspaceOwnerMembership({
    coreDb: f.db,
    ownerUserId: localUserId,
    workspaceId: DEMO_WORKSPACE_ID,
  });
  const agentSessionId = allocateEntityId('as');
  const originalReference = await createVaultReference(f.db, {
    ...createInput(),
    backendKind: 'encrypted-file',
    now: () => timestamp,
  });
  const grant = await createVaultGrant(f.db, {
    grantId: allocateEntityId('grant'),
    vaultReferenceId: originalReference.referenceId,
    ownerScope: 'server',
    lifetime: 'agent-session',
    targetAgentSessionId: agentSessionId,
    targetAgentId: 'agent_codex_host',
    allowedInjectionPaths: ['backend-provider'],
    expiresAt: '2099-01-01T00:00:00.000Z',
    now: () => timestamp,
  });
  // This is a resolved direct-server declaration, not an authored Workspace requirement.
  const providerDeclaration = {
    id: 'native_generation_provider',
    vaultGrantId: grant.grantId,
    visibility: 'sandbox-provider' as const,
    provider: {
      instanceId: 'native-generation',
      type: 'github_mcp',
      credentialKey: 'GITHUB_TOKEN',
      profileId: 'github_mcp',
    },
  };
  const setup = createTestAgentSetup({
    imageRef: `sha256:${'a'.repeat(64)}`,
    requiredCapabilities: ['trusted-worker-inference-relay'],
    credentialDeclarations: [providerDeclaration],
  });
  await store.createAgentSession({
    id: agentSessionId,
    agentId: setup.manifest.id,
    workspaceId: DEMO_WORKSPACE_ID,
    threadId: DEMO_THREAD_ID,
    status: 'idle',
    message: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const createdTurn = await store.createTurn(
    DEMO_WORKSPACE_ID,
    DEMO_THREAD_ID,
    'Native Provider generation one',
    { kind: 'user', id: localUserId },
    null,
    { startedAt: timestamp }
  );
  const turn = await store.updateTurn(createdTurn.id, {
    agentId: setup.manifest.id,
    agentSessionId,
  });
  const entry = createSchedulerAdmissionEntry(f.db, {
    backendId: 'nanohost',
    triggerActor: turn.triggerActor,
    profileRef: 'profile_worker',
    queueEntryId: `queue_${turn.id}`,
    requestId: randomUUID(),
    requestedAgentId: setup.manifest.id,
    threadId: turn.threadId,
    turnId: turn.id,
    inputRef: schedulerFixtureInput(DEMO_WORKSPACE_ID, turn.id, 'Native Provider generation one'),
    workspaceId: DEMO_WORKSPACE_ID,
    now: () => timestamp,
  });
  const unlock = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(f.db.dataRoot, 'vault-generation'),
  });
  const workspaceDb = openWorkspaceDb(f.db.dataRoot, DEMO_WORKSPACE_ID);
  let ownerStage = 'primary-preparation';
  try {
    unlock.unlock({ masterKey: Buffer.alloc(32, 37) });
    const storedMaterial = unlock.backend().store({
      referenceId: originalReference.referenceId,
      material: 'synthetic-native-provider-generation-one',
      metadata: { ownerScope: 'server' },
    });
    expect(storedMaterial.currentVersion).toBe(1);
    expect(originalReference.currentVersion).toBe(1);
    const baseConfiguration = loadRuntimeConfig(f.db.dataRoot);
    const accessShape = {
      id: providerDeclaration.provider.profileId,
      credentialKey: providerDeclaration.provider.credentialKey,
      endpoints: [
        { name: 'github_api', host: 'api.github.com', port: 443, binaries: ['/usr/bin/curl'] },
      ],
    };
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...baseConfiguration,
      dataRoot: f.db.dataRoot,
      gatewayConfig: { ...baseConfiguration.gatewayConfig, providerAccessShapes: [accessShape] },
    });
    const resolverInput = {
      agentSetup: setup,
      agentSessionId,
      coreDb: f.db,
      turn,
      triggerActor: turn.triggerActor,
      workspaceRoots: [],
      backend: { kind: 'openshell' as const },
      vaultBackend: () => unlock.backend(),
      readRuntimeConfig: () => configuration,
      createdAt: timestamp,
      now: () => timestamp,
    };
    const attempt = recordTestExecutionAttempt(f.db, {
      entry,
      attemptId: allocateEntityId('attempt'),
      agentSessionId,
      inputRef: `aepsnap_${turn.id}_${agentSessionId}`,
      bindingRef: `lease-binding:${turn.id}`,
      sessionCompatibilityKey: resolveAgentSessionCompatibilityKey(resolverInput),
      now: () => timestamp,
    });
    // The actual reference-only producer owns these ids/version; preparation publishes no receipt.
    const prepared: ResolvedAgentEnvironmentProviderCredential[] = [];
    const environmentPackage = await resolveAgentEnvironmentPackage({
      ...resolverInput,
      providerCredentialSink: (binding) => {
        prepared.push(binding);
      },
    });
    expect(prepared).toHaveLength(1);
    const binding = prepared[0];
    if (!binding) throw new Error('The original reference-only Provider binding is absent.');
    expect(binding).toMatchObject({
      declarationId: providerDeclaration.id,
      grantId: grant.grantId,
      vaultReferenceId: originalReference.referenceId,
      materialVersion: originalReference.currentVersion,
      providerInstanceId: providerDeclaration.provider.instanceId,
      credentialKey: providerDeclaration.provider.credentialKey,
      accessShape,
    });
    expect(Object.hasOwn(binding, 'credentialValue')).toBe(false);
    expect(Object.hasOwn(binding, 'synthetic')).toBe(false);
    // A native-owner command input, NOT a fabricated retained receipt or protection proof.
    // Only the actual native completion owner below can publish its canonical result.
    const receipt: CreateVaultInjectionReceiptInput = {
      receiptId: binding.receiptId,
      planId: binding.planId,
      grantId: binding.grantId,
      agentSessionId: environmentPackage.scope.agentSessionId,
      backendSummary: `sandbox-provider:${providerDeclaration.provider.type}`,
      injectedAt: timestamp,
      expiresAt: grant.expiresAt,
      revocationStatus: 'active',
    };
    const ledger = recordAgentEnvironmentPackageSnapshot(workspaceDb, {
      environmentPackage,
      createdAt: timestamp,
    });
    expect(ledger.snapshotId).toBe(environmentPackage.snapshotId);
    expect(ledger.agentSessionId).toBe(agentSessionId);
    assertCurrentWorkerCredentialAuthority(f.db, environmentPackage);
    const originalPlan = getVaultInjectionPlan(f.db, receipt.planId);
    if (!originalPlan) throw new Error('The original native Provider plan is absent.');
    expect(originalPlan).toMatchObject({
      grantId: grant.grantId,
      packageSnapshotId: environmentPackage.snapshotId,
      injectionVisibility: 'backend-provider',
      targetEnvVarName: providerDeclaration.provider.credentialKey,
    });
    expect(receipt.grantId).toBe(grant.grantId);
    expect(receipt.agentSessionId).toBe(agentSessionId);
    expect(getVaultGrant(f.db, originalPlan.grantId)).toEqual(grant);
    expect(grant.targetAgentSessionId).toBe(environmentPackage.scope.agentSessionId);
    const workerAuthority = {
      consumer: {
        snapshotId: environmentPackage.snapshotId,
        scope: {
          workspaceId: environmentPackage.scope.workspaceId,
          threadId: environmentPackage.scope.threadId,
          turnId: environmentPackage.scope.turnId,
          agentSessionId: environmentPackage.scope.agentSessionId,
          triggerActor: environmentPackage.scope.triggerActor,
        },
        agent: { agentId: environmentPackage.agent.agentId },
      },
      declarations: environmentPackage.credentials.declarations,
    };
    expect(listVaultInjectionReceipts(f.db)).toEqual([]);
    const rotated = unlock.backend().rotate({
      referenceId: originalReference.referenceId,
      material: 'synthetic-native-provider-generation-two',
    });
    expect(rotated.currentVersion).toBe(2);
    const client = getControlStoreWorkerClient();
    const advanced = await client.vault(f.db, 'reference-advance', {
      expectedWriterGeneration: 0,
      referenceId: originalReference.referenceId,
      currentVersion: 2,
      now: () => timestamp,
    });
    expect(advanced).toMatchObject({
      referenceId: originalReference.referenceId,
      currentVersion: 2,
    });
    expect(getVaultReference(f.db, originalReference.referenceId)?.currentVersion).toBe(2);
    const staleAuthority = {
      ...workerAuthority,
      materialVersion: originalReference.currentVersion,
    };
    const staleRecord = { ...receipt, workerAuthority: staleAuthority };
    // Parent enables ONLY the accepted transient codec field for OLD. No unknown-field
    // decoder failure is a verdict; this request must reach the real original native body.
    expect(
      ControlVaultInputSchema.safeParse({ kind: 'receipt-create', record: staleRecord }).success
    ).toBe(true);
    const beforeStale = f.submissions();
    const stale = await f.start(() => client.vault(f.db, 'receipt-create', staleRecord)).result;
    expect(f.submissions()).toBe(beforeStale + 1);
    if (stale.ok) expect(getVaultInjectionReceipt(f.db, receipt.receiptId)).toEqual(stale.value);
    // FIRST deciding assertion: OLD must actually commit this stale canonical receipt.
    expect(getVaultInjectionReceipt(f.db, receipt.receiptId)).toBeNull();
    expect(stale.ok).toBe(false);

    // The remaining arms run only after the actual generation refusal frontier on NEW.
    ownerStage = 'other-grant-create';
    const otherGrant = await createVaultGrant(f.db, {
      grantId: allocateEntityId('grant'),
      vaultReferenceId: originalReference.referenceId,
      ownerScope: 'server',
      lifetime: 'agent-session',
      targetAgentSessionId: agentSessionId,
      targetAgentId: setup.manifest.id,
      allowedInjectionPaths: ['backend-provider'],
      expiresAt: grant.expiresAt,
      now: () => timestamp,
    });
    ownerStage = 'wrong-key-plan-create';
    const wrongKeyPlan = await createVaultInjectionPlan(f.db, {
      planId: `plan_wrong_key_${randomUUID()}`,
      grantId: grant.grantId,
      packageSnapshotId: environmentPackage.snapshotId,
      injectionVisibility: 'backend-provider',
      targetEnvVarName: 'OTHER_TOKEN',
      backendCapabilityRequirement: originalPlan.backendCapabilityRequirement,
      expirationBehavior: originalPlan.expirationBehavior,
      revocationBehavior: originalPlan.revocationBehavior,
      redactionRule: originalPlan.redactionRule,
      now: () => timestamp,
    });
    const currentAuthority = { ...workerAuthority, materialVersion: 2 };
    const refusals = [
      { label: 'missing-version', record: { ...receipt, workerAuthority } },
      { label: 'missing-worker-authority', record: receipt },
      {
        label: 'missing-parent-plan',
        record: {
          ...receipt,
          planId: `plan_missing_${randomUUID()}`,
          workerAuthority: currentAuthority,
        },
      },
      {
        label: 'different-real-grant',
        record: { ...receipt, grantId: otherGrant.grantId, workerAuthority: currentAuthority },
      },
      {
        label: 'different-real-plan-key',
        record: { ...receipt, planId: wrongKeyPlan.planId, workerAuthority: currentAuthority },
      },
    ];
    for (const { label, record } of refusals) {
      ownerStage = label;
      expect(
        ControlVaultInputSchema.safeParse({ kind: 'receipt-create', record }).success,
        label
      ).toBe(true);
      const before = f.submissions();
      const result = await f.start(() => client.vault(f.db, 'receipt-create', record)).result;
      expect(f.submissions(), label).toBe(before + 1);
      expect(result.ok, label).toBe(false);
      expect(getVaultInjectionReceipt(f.db, receipt.receiptId), label).toBeNull();
    }
    ownerStage = 'first-current-receipt';
    const firstCurrentRecord = { ...receipt, workerAuthority: currentAuthority };
    expect(
      ControlVaultInputSchema.safeParse({ kind: 'receipt-create', record: firstCurrentRecord })
        .success
    ).toBe(true);
    const beforeFirstCurrent = f.submissions();
    const firstCurrent = await f.start(() =>
      client.vault(f.db, 'receipt-create', firstCurrentRecord)
    ).result;
    expect(f.submissions()).toBe(beforeFirstCurrent + 1);
    expect(firstCurrent.ok).toBe(true);
    if (!firstCurrent.ok) throw firstCurrent.error;
    expect(firstCurrent.value).toMatchObject({
      receiptId: receipt.receiptId,
      planId: originalPlan.planId,
      grantId: grant.grantId,
      agentSessionId,
      attemptId: null,
      exposureClass: null,
      exposureEndedAt: null,
      revocationStatus: 'active',
    });
    expect(getVaultInjectionReceipt(f.db, receipt.receiptId)).toEqual(firstCurrent.value);
    expect(listVaultInjectionReceipts(f.db)).toEqual([firstCurrent.value]);
    expect(getVaultReference(f.db, originalReference.referenceId)?.currentVersion).toBe(2);
    expect(getVaultGrant(f.db, grant.grantId)).toEqual(grant);
    expect(getVaultInjectionPlan(f.db, originalPlan.planId)).toEqual(originalPlan);
    // No Harness/SDK/Worker operation was ever submitted; all prefix native calls are joined.
    expect(attempt.operationId).toBeNull();

    // Independent actual Thread/Session: never fake termination of the still-running first Turn.
    ownerStage = 'independent-thread-create';
    const secondThread = await store.createThread(
      DEMO_WORKSPACE_ID,
      'Native independent mixed credentials'
    );
    const secondTimestamp = new Date().toISOString();
    const secondSessionId = allocateEntityId('as');
    ownerStage = 'independent-session-create';
    await store.createAgentSession({
      id: secondSessionId,
      agentId: setup.manifest.id,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: secondThread.id,
      status: 'idle',
      message: null,
      createdAt: secondTimestamp,
      updatedAt: secondTimestamp,
    });
    ownerStage = 'independent-provider-grant';
    const secondGrant = await createVaultGrant(f.db, {
      grantId: allocateEntityId('grant'),
      vaultReferenceId: originalReference.referenceId,
      ownerScope: 'server',
      lifetime: 'agent-session',
      targetAgentSessionId: secondSessionId,
      targetAgentId: setup.manifest.id,
      allowedInjectionPaths: ['backend-provider'],
      expiresAt: grant.expiresAt,
      now: () => secondTimestamp,
    });
    ownerStage = 'independent-file-reference';
    const fileReference = await createVaultReference(f.db, {
      ...createInput(),
      backendKind: 'encrypted-file',
      referenceId: allocateEntityId('vault'),
      displayName: 'Native independent file',
      now: () => secondTimestamp,
    });
    unlock.backend().store({
      referenceId: fileReference.referenceId,
      material: 'synthetic-independent-file',
      metadata: { ownerScope: 'server' },
    });
    ownerStage = 'independent-file-grant';
    const fileGrant = await createVaultGrant(f.db, {
      grantId: allocateEntityId('grant'),
      vaultReferenceId: fileReference.referenceId,
      ownerScope: 'server',
      lifetime: 'agent-session',
      targetAgentSessionId: secondSessionId,
      targetAgentId: setup.manifest.id,
      allowedInjectionPaths: ['runtime-file'],
      expiresAt: grant.expiresAt,
      now: () => secondTimestamp,
    });
    const secondProviderDeclaration = { ...providerDeclaration, vaultGrantId: secondGrant.grantId };
    const secondSetup = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
      credentialDeclarations: [
        secondProviderDeclaration,
        {
          id: 'independent_native_file',
          vaultGrantId: fileGrant.grantId,
          visibility: 'runtime-file',
          targetPath: '/sandbox/credentials/independent_native.txt',
        },
      ],
    });
    ownerStage = 'independent-turn-create';
    const createdSecondTurn = await store.createTurn(
      DEMO_WORKSPACE_ID,
      secondThread.id,
      'Native independent current generation',
      { kind: 'user', id: localUserId },
      null,
      { startedAt: secondTimestamp }
    );
    const secondTurn = await store.updateTurn(createdSecondTurn.id, {
      agentId: secondSetup.manifest.id,
      agentSessionId: secondSessionId,
    });
    ownerStage = 'independent-admission';
    const secondEntry = createSchedulerAdmissionEntry(f.db, {
      backendId: 'nanohost',
      triggerActor: secondTurn.triggerActor,
      profileRef: 'profile_worker',
      queueEntryId: `queue_${secondTurn.id}`,
      requestId: randomUUID(),
      requestedAgentId: secondSetup.manifest.id,
      threadId: secondThread.id,
      turnId: secondTurn.id,
      inputRef: schedulerFixtureInput(
        DEMO_WORKSPACE_ID,
        secondTurn.id,
        'Native independent current generation'
      ),
      workspaceId: DEMO_WORKSPACE_ID,
      now: () => secondTimestamp,
    });
    const secondResolverInput = {
      ...resolverInput,
      agentSetup: secondSetup,
      agentSessionId: secondSessionId,
      turn: secondTurn,
      triggerActor: secondTurn.triggerActor,
      createdAt: secondTimestamp,
      now: () => secondTimestamp,
    };
    ownerStage = 'independent-compatibility-and-attempt';
    const secondAttempt = recordTestExecutionAttempt(f.db, {
      entry: secondEntry,
      attemptId: allocateEntityId('attempt'),
      agentSessionId: secondSessionId,
      inputRef: `aepsnap_${secondTurn.id}_${secondSessionId}`,
      bindingRef: `lease-binding:${secondTurn.id}`,
      sessionCompatibilityKey: resolveAgentSessionCompatibilityKey(secondResolverInput),
      now: () => secondTimestamp,
    });
    const secondProviders: ResolvedAgentEnvironmentProviderCredential[] = [];
    const secondFiles: ResolvedAgentEnvironmentRuntimeFileCredential[] = [];
    ownerStage = 'independent-aep-produce';
    const secondPackage = await resolveAgentEnvironmentPackage({
      ...secondResolverInput,
      providerCredentialSink: (value) => {
        secondProviders.push(value);
      },
      runtimeFileCredentialSink: (value) => {
        secondFiles.push(value);
      },
    });
    expect(secondProviders).toHaveLength(1);
    expect(secondFiles).toHaveLength(1);
    const secondBinding = secondProviders[0];
    const fileBinding = secondFiles[0];
    if (!secondBinding || !fileBinding)
      throw new Error('Actual independent binding production is absent.');
    expect(secondBinding).toMatchObject({
      grantId: secondGrant.grantId,
      vaultReferenceId: originalReference.referenceId,
      materialVersion: 2,
      credentialKey: providerDeclaration.provider.credentialKey,
      accessShape,
    });
    expect(fileBinding).toMatchObject({
      grantId: fileGrant.grantId,
      vaultReferenceId: fileReference.referenceId,
      materialVersion: 1,
    });
    expect(Object.hasOwn(secondBinding, 'credentialValue')).toBe(false);
    expect(Object.hasOwn(fileBinding, 'credentialValue')).toBe(false);
    ownerStage = 'independent-ledger';
    const secondLedger = recordAgentEnvironmentPackageSnapshot(workspaceDb, {
      environmentPackage: secondPackage,
      createdAt: secondTimestamp,
    });
    expect(secondLedger.snapshotId).toBe(secondPackage.snapshotId);
    expect(secondLedger.agentSessionId).toBe(secondSessionId);
    expect(secondPackage.snapshotId).not.toBe(environmentPackage.snapshotId);
    expect(secondPackage.scope.threadId).toBe(secondThread.id);
    expect(secondPackage.scope.threadId).not.toBe(environmentPackage.scope.threadId);
    expect(secondPackage.scope.agentSessionId).toBe(secondSessionId);
    expect(secondPackage.scope.agentSessionId).not.toBe(agentSessionId);
    expect(secondPackage.agent.agentId).toBe(environmentPackage.agent.agentId);
    assertCurrentWorkerCredentialAuthority(f.db, secondPackage);
    const secondPlan = getVaultInjectionPlan(f.db, secondBinding.planId);
    const filePlan = getVaultInjectionPlan(f.db, fileBinding.planId);
    if (!secondPlan || !filePlan) throw new Error('Actual independent native plans are absent.');
    expect(secondPlan).toMatchObject({
      grantId: secondGrant.grantId,
      packageSnapshotId: secondPackage.snapshotId,
      injectionVisibility: 'backend-provider',
    });
    expect(filePlan).toMatchObject({
      grantId: fileGrant.grantId,
      packageSnapshotId: secondPackage.snapshotId,
      injectionVisibility: 'runtime-file',
    });
    expect(getVaultGrant(f.db, secondGrant.grantId)?.targetAgentSessionId).toBe(secondSessionId);
    expect(getVaultGrant(f.db, fileGrant.grantId)?.targetAgentSessionId).toBe(secondSessionId);
    expect(getVaultGrant(f.db, grant.grantId)).toEqual(grant);
    const secondAuthority = {
      consumer: {
        snapshotId: secondPackage.snapshotId,
        scope: {
          workspaceId: secondPackage.scope.workspaceId,
          threadId: secondPackage.scope.threadId,
          turnId: secondPackage.scope.turnId,
          agentSessionId: secondPackage.scope.agentSessionId,
          triggerActor: secondPackage.scope.triggerActor,
        },
        agent: { agentId: secondPackage.agent.agentId },
      },
      declarations: secondPackage.credentials.declarations,
    };
    const currentSecondAuthority = {
      ...secondAuthority,
      materialVersion: secondBinding.materialVersion,
    };
    const secondReceipt: CreateVaultInjectionReceiptInput = {
      receiptId: secondBinding.receiptId,
      planId: secondBinding.planId,
      grantId: secondBinding.grantId,
      agentSessionId: secondPackage.scope.agentSessionId,
      backendSummary: `sandbox-provider:${secondProviderDeclaration.provider.type}`,
      injectedAt: secondTimestamp,
      expiresAt: secondGrant.expiresAt,
      revocationStatus: 'active',
    };
    // Both AEPs are actual. A real public plan production deliberately mixes the FIRST
    // recorded snapshot with the SECOND narrow grant, whose valid consumer/Session/version
    // all otherwise match. No forged AEP or broadened first grant masks the package join.
    ownerStage = 'mixed-real-snapshot-plan-create';
    const mixedPlan = await createVaultInjectionPlan(f.db, {
      planId: `plan_mixed_actual_aep_${randomUUID()}`,
      grantId: secondGrant.grantId,
      packageSnapshotId: environmentPackage.snapshotId,
      injectionVisibility: 'backend-provider',
      targetEnvVarName: secondBinding.credentialKey,
      backendCapabilityRequirement: secondPlan.backendCapabilityRequirement,
      expirationBehavior: secondPlan.expirationBehavior,
      revocationBehavior: secondPlan.revocationBehavior,
      redactionRule: secondPlan.redactionRule,
      now: () => secondTimestamp,
    });
    expect(mixedPlan.packageSnapshotId).toBe(ledger.snapshotId);
    expect(mixedPlan.packageSnapshotId).not.toBe(secondLedger.snapshotId);
    expect(mixedPlan.grantId).toBe(secondBinding.grantId);
    expect(mixedPlan.targetEnvVarName).toBe(secondBinding.credentialKey);
    const mixedRecord = {
      ...secondReceipt,
      planId: mixedPlan.planId,
      workerAuthority: currentSecondAuthority,
    };
    expect(
      ControlVaultInputSchema.safeParse({ kind: 'receipt-create', record: mixedRecord }).success
    ).toBe(true);
    ownerStage = 'mixed-real-aep-refusal';
    const beforeMixed = f.submissions();
    const mixed = await f.start(() => client.vault(f.db, 'receipt-create', mixedRecord)).result;
    expect(f.submissions()).toBe(beforeMixed + 1);
    expect(mixed.ok).toBe(false);
    expect(getVaultInjectionReceipt(f.db, secondReceipt.receiptId)).toBeNull();
    expect(getVaultInjectionReceipt(f.db, receipt.receiptId)).toEqual(firstCurrent.value);

    // Use the genuine FIRST stored Session only as a mismatching receipt field. The actual
    // SECOND AEP/plan/grant/current generation otherwise match, isolating the Session join.
    const wrongSessionRecord = {
      ...secondReceipt,
      agentSessionId,
      workerAuthority: currentSecondAuthority,
    };
    expect(
      ControlVaultInputSchema.safeParse({ kind: 'receipt-create', record: wrongSessionRecord })
        .success
    ).toBe(true);
    ownerStage = 'different-real-session-refusal';
    const beforeSession = f.submissions();
    const differentSession = await f.start(() =>
      client.vault(f.db, 'receipt-create', wrongSessionRecord)
    ).result;
    expect(f.submissions()).toBe(beforeSession + 1);
    expect(differentSession.ok).toBe(false);
    expect(getVaultInjectionReceipt(f.db, secondReceipt.receiptId)).toBeNull();

    // The actual mixed AEP's file arm MUST accept without a Provider generation witness.
    const fileReceipt: CreateVaultInjectionReceiptInput = {
      receiptId: fileBinding.receiptId,
      planId: fileBinding.planId,
      grantId: fileBinding.grantId,
      agentSessionId: secondPackage.scope.agentSessionId,
      backendSummary: 'credential-file:pending-placement-proof',
      injectedAt: secondTimestamp,
      expiresAt: fileGrant.expiresAt,
      revocationStatus: 'active',
    };
    const fileRecord = { ...fileReceipt, workerAuthority: secondAuthority };
    expect(Object.hasOwn(fileRecord.workerAuthority, 'materialVersion')).toBe(false);
    expect(
      ControlVaultInputSchema.safeParse({ kind: 'receipt-create', record: fileRecord }).success
    ).toBe(true);
    ownerStage = 'mixed-aep-file-without-version';
    const beforeFile = f.submissions();
    const file = await f.start(() => client.vault(f.db, 'receipt-create', fileRecord)).result;
    expect(f.submissions()).toBe(beforeFile + 1);
    expect(file.ok).toBe(true);
    if (!file.ok) throw file.error;
    expect(file.value).toMatchObject({
      receiptId: fileBinding.receiptId,
      planId: fileBinding.planId,
      grantId: fileGrant.grantId,
      agentSessionId: secondSessionId,
      revocationStatus: 'active',
    });
    expect(getVaultInjectionReceipt(f.db, fileBinding.receiptId)).toEqual(file.value);
    expect(listVaultInjectionReceipts(f.db)).toHaveLength(2);
    expect(listVaultInjectionReceipts(f.db)).toEqual(
      expect.arrayContaining([firstCurrent.value, file.value])
    );

    const secondCurrentRecord = { ...secondReceipt, workerAuthority: currentSecondAuthority };
    expect(
      ControlVaultInputSchema.safeParse({ kind: 'receipt-create', record: secondCurrentRecord })
        .success
    ).toBe(true);
    ownerStage = 'paired-independent-current-provider';
    const beforeSecondCurrent = f.submissions();
    const secondCurrent = await f.start(() =>
      client.vault(f.db, 'receipt-create', secondCurrentRecord)
    ).result;
    expect(f.submissions()).toBe(beforeSecondCurrent + 1);
    expect(secondCurrent.ok).toBe(true);
    if (!secondCurrent.ok) throw secondCurrent.error;
    expect(secondCurrent.value).toMatchObject({
      receiptId: secondBinding.receiptId,
      planId: secondBinding.planId,
      grantId: secondGrant.grantId,
      agentSessionId: secondSessionId,
      revocationStatus: 'active',
    });
    expect(getVaultInjectionReceipt(f.db, secondBinding.receiptId)).toEqual(secondCurrent.value);
    expect(listVaultInjectionReceipts(f.db)).toHaveLength(3);
    expect(listVaultInjectionReceipts(f.db)).toEqual(
      expect.arrayContaining([firstCurrent.value, file.value, secondCurrent.value])
    );
    expect(getVaultReference(f.db, originalReference.referenceId)?.currentVersion).toBe(2);
    expect(getVaultGrant(f.db, grant.grantId)).toEqual(grant);
    expect(getVaultGrant(f.db, secondGrant.grantId)).toEqual(secondGrant);
    expect(getVaultInjectionPlan(f.db, originalPlan.planId)).toEqual(originalPlan);
    expect(getVaultInjectionPlan(f.db, secondPlan.planId)).toEqual(secondPlan);
    expect(store.getTurnById(turn.id).status).toBe('running');
    expect(store.getTurnById(secondTurn.id).status).toBe('running');
    expect(secondAttempt.operationId).toBeNull();
  } catch (error) {
    if (error instanceof ControlStoreWorkerError)
      throw new Error(`Native generation fixture owner stage: ${ownerStage}.`, { cause: error });
    throw error;
  } finally {
    unlock.lock();
    workspaceDb.sqlite.close();
  }
}, 30_000);

// COORD04:04 retains the original receipt bound while the complete session projection is counted as pending bytes.
describe('Vault session authority envelope admission', () => {
  it('admits a large complete authority projection while preserving receipt and full-request accounting bounds', () => {
    const agentSessionId = 'as_00000000-0000-7a76-a462-96e7448d3d9c';
    const grantId = 'grant_00000000-0000-7a76-a462-96e7448d3d9c';
    const receipt = {
      receiptId: 'receipt_session_envelope',
      planId: 'plan_session_envelope',
      grantId,
      agentSessionId,
      backendSummary: 'Synthetic completed private delivery.',
      injectedAt: clock,
      revocationStatus: 'active',
    };
    // This is a protocol shape fixture only. It does not claim any durable grant or successful sink.
    const workerAuthority = {
      consumer: {
        snapshotId: 'snapshot_session_envelope',
        scope: {
          workspaceId,
          threadId: 'th_00000000-0000-7a76-a462-96e7448d3d9c',
          turnId: 'tu_00000000-0000-7a76-a462-96e7448d3d9c',
          agentSessionId,
          triggerActor: { kind: 'user', id: 'usr_00000000-0000-7a76-a462-96e7448d3d9c' },
        },
        agent: { agentId: 'agent_session_envelope' },
      },
      declarations: Array.from({ length: 8192 }, (_, index) => ({
        id: `static_file_${index}`,
        vaultGrantId: grantId,
        visibility: 'runtime-file',
        targetPath: `/sandbox/synthetic-session-envelope/${index}`,
      })),
    };
    const frame = {
      version: CONTROL_WORKER_VERSION,
      id: 1,
      operation: 'vault',
      database: 'core:synthetic-session-envelope',
      input: { kind: 'receipt-create', record: { ...receipt, workerAuthority } },
    };
    expect(Buffer.byteLength(JSON.stringify(workerAuthority))).toBeGreaterThan(1024 * 1024);
    expect(isControlWorkerRequest(frame)).toBe(true);
    expect(controlWorkerInputBytes(frame as Parameters<typeof controlWorkerInputBytes>[0])).toBe(
      Buffer.byteLength(JSON.stringify(frame))
    );
    expect(
      controlWorkerInputBytes(frame as Parameters<typeof controlWorkerInputBytes>[0])
    ).toBeGreaterThan(1024 * 1024);
    expect(
      controlWorkerInputBytes(frame as Parameters<typeof controlWorkerInputBytes>[0])
    ).toBeLessThan(64 * 1024 * 1024);
    expect(CONTROL_WORKER_LIMITS.pendingBytes).toBe(64 * 1024 * 1024);
    const oversizedReceipt = { ...receipt, backendSummary: 'x'.repeat(1024 * 1024) };
    expect(
      isControlWorkerRequest({
        ...frame,
        input: { kind: 'receipt-create', record: { ...oversizedReceipt, workerAuthority } },
      })
    ).toBe(false);
    expect(
      isControlWorkerRequest({
        ...frame,
        input: { kind: 'receipt-create', record: oversizedReceipt },
      })
    ).toBe(false);
    expect(
      isControlWorkerRequest({
        ...frame,
        input: { kind: 'receipt-create', record: receipt },
      })
    ).toBe(true);
  });
});

// core/policy.md:56,82 and durable_execution_and_control_store.md:61 require deciding current issuer facts.
it.each([
  ['create', 'token'],
  ['create', 'administrator'],
  ['narrow', 'token'],
  ['narrow', 'administrator'],
] as const)(
  'refuses public Workspace grant %s after %s withdrawal before native BEGIN',
  async (action, withdrawal) => {
    const { createOpenKitAccessTokenRecord, revokeOpenKitAccessTokenRecord } = await import(
      '../auth/access-token-store.js'
    );
    const { Worker } = await import('node:worker_threads');
    const { FsStore } = await import('../lib/store.js');
    const { createOperationInvocation } = await import('../operation-composition.js');
    const { createVaultUnlockState } = await import('../vault/vault-unlock-state.js');
    const { listVaultGrants } = await import('../vault/vault-grants.js');
    const { listSqliteAuditEvents } = await import('../audit-events.js');
    const { openWorkspaceDb } = await import('./db.js');
    const { applyScopedMigrations } = await import('./migrate.js');
    const f = await fixture();
    const userId = ensureLocalUser(f.db);
    const token = createOpenKitAccessTokenRecord(f.db, {
      ownerUserId: userId,
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2999-01-01T00:00:00Z',
    });
    const actor = {
      kind: 'token',
      userId,
      tokenId: token.tokenId,
      tokenScope: 'server-admin',
    } as const;
    const store = new FsStore({ dataRoot: f.db.dataRoot });
    const workspace = await store.createWorkspace('Late issuer withdrawal');
    recordWorkspaceOwnerMembership({
      coreDb: f.db,
      workspaceId: workspace.id,
      ownerUserId: userId,
    });
    const unlock = createVaultUnlockState({
      backendKind: 'encrypted-file',
      storeDir: join(f.db.dataRoot, 'synthetic-vault'),
    });
    unlock.unlock({ masterKey: Buffer.alloc(32, 19) });
    const invoke = createOperationInvocation({
      coreDb: f.db,
      dataRoot: f.db.dataRoot,
      store,
      repositoryWorkspaceDb: (id: string) => {
        const db = openWorkspaceDb(f.db.dataRoot, id);
        applyScopedMigrations(db);
        return db;
      },
      inflightCommands: new WeakMap(),
      vaultUnlockState: unlock,
    });
    const call = (operation: string, input: unknown) =>
      invoke(operation as never, input as never, { kind: 'public', actor }) as Promise<
        Record<string, unknown>
      >;
    let operation: ReturnType<typeof f.start> | undefined;
    try {
      const reference = await call('vault.secret-create', {
        workspaceId: workspace.id,
        secretKind: 'mcp-credential',
        material: 'synthetic-late-issuer',
      });
      const old = await call('vault.grant-create', {
        workspaceId: workspace.id,
        referenceId: reference.referenceId,
        injectionPath: 'runtime-file',
      });
      const grantsBefore = listVaultGrants(f.db);
      const successfulAuditIds = () =>
        listSqliteAuditEvents(f.db.sqlite)
          .filter(
            (event) =>
              event.outcome === 'succeeded' &&
              ['vault.workspace_grant', 'vault.workspace_narrow-grant'].includes(event.action)
          )
          .map((event) => event.id);
      const auditBefore = successfulAuditIds();
      const nativeRefusals: string[] = [];
      const emit = Worker.prototype.emit;
      const refusalSpy = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
        this: InstanceType<typeof Worker>,
        event: string | symbol,
        ...args: unknown[]
      ) {
        const reply = args[0] as { status?: string; commit?: string } | undefined;
        if (event === 'message' && reply?.status === 'error' && reply.commit)
          nativeRefusals.push(reply.commit);
        return emit.call(this, event, ...args);
      });
      arm(f, 1);
      operation = f.start(() =>
        action === 'create'
          ? call('vault.grant-create', {
              workspaceId: workspace.id,
              referenceId: reference.referenceId,
              injectionPath: 'runtime-file',
            })
          : call('vault.grant-narrow', {
              workspaceId: workspace.id,
              grantId: old.grantId,
              constraints: { expiresAt: '2998-01-01T00:00:00.000Z' },
            })
      );
      await reached(f, operation);
      // These are the actual identity owners. BEGIN is still held, so no competing writer is blocked.
      if (withdrawal === 'token') revokeOpenKitAccessTokenRecord(f.db, token.tokenId);
      else f.db.sqlite.transaction(() => disableCanonicalUser(f.db, userId))();
      releaseNative(f.gate);
      const result = await operation.result;
      // Public refusal plus complete durable equality is the deciding not-committed oracle.
      expect(result.ok).toBe(false);
      expect(nativeRefusals).toEqual(['not-committed']);
      refusalSpy.mockRestore();
      if (result.ok) throw new Error('Withdrawn issuer published a successful grant mutation.');
      expect(result.error).toHaveProperty('status');
      expect([403, 409]).toContain((result.error as { status: number }).status);
      expect(listVaultGrants(f.db)).toEqual(grantsBefore);
      expect(listVaultGrants(f.db).find((grant) => grant.grantId === old.grantId)).toEqual(
        grantsBefore.find((grant) => grant.grantId === old.grantId)
      );
      expect(successfulAuditIds()).toEqual(auditBefore);
    } finally {
      releaseNative(f.gate);
      await operation?.result;
      unlock.lock();
    }
  }
);

// Core Vault and Durable Control Store: the existing grant-revoke owner decides after FIFO,
// and grant/plan/receipt projection changes share its savepoint and covering FULL ACK.
describe('native User reference owner withdrawal', () => {
  it.each([
    'full-ack-and-cold-read',
    'projection-rollback',
    'requester-disabled',
    'token-revoked',
    'reference-owner-changed',
    'grant-workspace-changed',
  ] as const)(
    'preserves current owner authority and the original withdrawal tuple (%s)',
    async (scenario) => {
      const f = await fixture();
      const localUserId = ensureLocalUser(f.db);
      const auth = createBetterAuth(f.db, { env: {} });
      const { user } = await auth.api.signUpEmail({
        body: {
          name: 'Native reference owner',
          email: `${randomUUID()}@example.invalid`,
          password: randomUUID(),
        },
      });
      let actor: Actor = { kind: 'session', userId: user.id };
      let tokenId: string | undefined;
      if (scenario === 'token-revoked') {
        const token = createOpenKitAccessTokenRecord(f.db, {
          ownerUserId: user.id,
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: '2999-01-01T00:00:00.000Z',
        });
        tokenId = token.tokenId;
        actor = { kind: 'token', userId: user.id, tokenId, tokenScope: 'server-admin' };
      }
      recordWorkspaceOwnerMembership({ coreDb: f.db, workspaceId, ownerUserId: localUserId });
      const otherWorkspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba202';
      recordWorkspaceOwnerMembership({
        coreDb: f.db,
        workspaceId: otherWorkspaceId,
        ownerUserId: localUserId,
      });
      const reference = await createVaultReference(f.db, {
        ...createInput(),
        ownerScope: 'user',
        userId: user.id,
      });
      const grant = await createVaultGrant(f.db, {
        grantId: 'grant_00000000-0000-7a76-a462-96e7448d3d9c',
        vaultReferenceId: referenceId,
        ownerScope: 'workspace',
        workspaceId,
        allowedInjectionPaths: ['gateway-only'],
        lifetime: 'workspace',
      });
      const untouched = await createVaultGrant(f.db, {
        ...grant,
        grantId: 'grant_00000000-0000-7a76-a462-96e7448d3d9d',
        workspaceId: otherWorkspaceId,
      });
      const plan = await createVaultInjectionPlan(f.db, {
        planId: 'plan_native_user_withdrawal',
        grantId: grant.grantId,
        injectionVisibility: 'gateway-only',
        expirationBehavior: 'Deny expired use.',
        revocationBehavior: 'Close affected connection.',
        redactionRule: 'Exclude material.',
        backendCapabilityRequirement: 'gateway-only',
      });
      const receipt = await createVaultInjectionReceipt(f.db, {
        receiptId: 'receipt_native_user_withdrawal',
        planId: plan.planId,
        grantId: grant.grantId,
        agentSessionId: 'as_00000000-0000-7a76-a462-96e7448d3d9c',
        backendSummary: 'Synthetic acknowledged connection.',
        injectedAt: clock,
        revocationStatus: 'active',
      });
      if (scenario === 'projection-rollback')
        f.db.sqlite.exec(`CREATE TRIGGER reject_user_withdrawal_projection
        BEFORE UPDATE ON vault_injection_receipts
        BEGIN SELECT RAISE(ABORT, 'Synthetic withdrawal projection failure'); END`);
      const commits = f.commits();
      const success = scenario === 'full-ack-and-cold-read';
      arm(f, success ? 2 : 1, success);
      const pending = f.start(() =>
        getControlStoreWorkerClient().vault(f.db, 'grant-revoke', {
          grantId: grant.grantId,
          // These are current records from the real owners, never an earlier allow Boolean.
          publicMutation: { actor, workspaceId, reference },
        })
      );
      try {
        await reached(f, pending);
        if (scenario === 'requester-disabled')
          f.db.sqlite.transaction(() => disableCanonicalUser(f.db, user.id))();
        else if (scenario === 'token-revoked') revokeOpenKitAccessTokenRecord(f.db, tokenId!);
        else if (scenario === 'reference-owner-changed')
          f.fixtureSql('UPDATE vault_references SET user_id = ? WHERE reference_id = ?').run(
            localUserId,
            referenceId
          );
        else if (scenario === 'grant-workspace-changed')
          f.fixtureSql('UPDATE vault_grants SET workspace_id = ? WHERE grant_id = ?').run(
            otherWorkspaceId,
            grant.grantId
          );
        // Storage owns the deliberate post-admission changes above. Product Main stays query-only.
        f.db.sqlite.pragma('query_only = ON');
        if (success) {
          expect(Atomics.load(f.gate, 4)).toBe(2); // SQLite FULL, read in the actual writer before COMMIT.
          expect(getVaultGrant(f.db, grant.grantId)).toEqual(grant);
          expect(getVaultInjectionPlan(f.db, plan.planId)).toEqual(plan);
          expect(listVaultInjectionReceipts(f.db)).toEqual([receipt]);
        }
        releaseNative(f.gate);
        if (success) {
          await reached(f, pending, 'reply');
          expect(f.commits() - commits).toBe(1);
          expect(getVaultGrant(f.db, grant.grantId)).toEqual({ ...grant, status: 'revoked' });
          expect(getVaultInjectionPlan(f.db, plan.planId)).toEqual({ ...plan, status: 'revoked' });
          expect(listVaultInjectionReceipts(f.db)).toEqual([
            { ...receipt, revocationStatus: 'revoked' },
          ]);
          expect(pending.settled()).toBe(false);
          deliverReplies();
          expect(await pending.result).toEqual({
            ok: true,
            value: { ...grant, status: 'revoked' },
          });
          await shutdownControlStoreWorkerClient();
          const cold = openCoreDb(f.db.dataRoot);
          try {
            expect(getVaultGrant(cold, grant.grantId)).toEqual({ ...grant, status: 'revoked' });
            expect(getVaultInjectionPlan(cold, plan.planId)).toEqual({
              ...plan,
              status: 'revoked',
            });
            expect(listVaultInjectionReceipts(cold)).toEqual([
              { ...receipt, revocationStatus: 'revoked' },
            ]);
            expect(getVaultGrant(cold, untouched.grantId)).toEqual(untouched);
            expect(getVaultReference(cold, referenceId)).toEqual(reference);
          } finally {
            cold.sqlite.close();
          }
        } else {
          expect(await pending.result).toMatchObject({
            ok: false,
            error: { commit: 'not-committed' },
          });
          if (scenario === 'projection-rollback')
            expect(await pending.result).toMatchObject({
              ok: false,
              error: { code: 'constraint', commit: 'not-committed' },
            });
          expect(getVaultGrant(f.db, grant.grantId)).toEqual(
            scenario === 'grant-workspace-changed'
              ? { ...grant, workspaceId: otherWorkspaceId }
              : grant
          );
          expect(getVaultInjectionPlan(f.db, plan.planId)).toEqual(plan);
          expect(listVaultInjectionReceipts(f.db)).toEqual([receipt]);
          expect(getVaultGrant(f.db, untouched.grantId)).toEqual(untouched);
        }
      } finally {
        releaseNative(f.gate);
        deliverReplies();
        await pending.result;
      }
    }
  );
});

/** Reuses the physical SQLite/FULL/reply instrument with a real fixed-User operation composition. */
async function nativeLoginFixture() {
  const f = await fixture();
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { FsStore } = await import('../lib/store.js');
  const { createRuntimeConfigManager } = await import('../config/runtime-config.js');
  const { PolicyInterception } = await import('../policy/interception.js');
  const { createOperationInvocation } = await import('../operation-composition.js');
  const { createVaultUnlockState } = await import('../vault/vault-unlock-state.js');
  const { openUserDb, openWorkspaceDb } = await import('./db.js');
  const { applyScopedMigrations } = await import('./migrate.js');
  const localUserId = ensureLocalUser(f.db);
  const { user } = await createBetterAuth(f.db, { env: {} }).api.signUpEmail({
    body: {
      name: 'Native Login owner',
      email: `${randomUUID()}@example.invalid`,
      password: randomUUID(),
    },
  });
  const actor: Actor = { kind: 'session', userId: user.id };
  const input = {
    ...createInput(),
    backendKind: 'encrypted-file' as const,
    ownerScope: 'user' as const,
    userId: user.id,
    login: {
      provider: 'codex' as const,
      accountId: 'synthetic-native-account',
      quarantined: false,
    },
  };
  const login = await createVaultReference(f.db, input);
  expect(
    login,
    'O1 prerequisite: real native owner must retain explicit Login metadata'
  ).toMatchObject({ login: input.login });
  const userDb = openUserDb(f.db.dataRoot, user.id);
  applyScopedMigrations(userDb);
  userDb.sqlite.close();
  mkdirSync(join(f.db.dataRoot, 'config'), { recursive: true });
  writeFileSync(join(f.db.dataRoot, 'config/server.jsonc'), JSON.stringify({ schemaVersion: 1 }));
  const invoke = createOperationInvocation({
    coreDb: f.db,
    dataRoot: f.db.dataRoot,
    store: new FsStore({ dataRoot: f.db.dataRoot }),
    repositoryUserDb: (id) => openUserDb(f.db.dataRoot, id),
    repositoryWorkspaceDb: (id) => openWorkspaceDb(f.db.dataRoot, id),
    inflightCommands: new WeakMap(),
    runtimeConfigManager: createRuntimeConfigManager({ dataRoot: f.db.dataRoot }),
    policyInterception: new PolicyInterception({
      id: 'native-login-test',
      version: `sha256:${'2'.repeat(64)}`,
      invoke: async () => ({ decision: 'allow' }),
    }),
    vaultUnlockState: createVaultUnlockState({
      backendKind: 'encrypted-file' as const,
      storeDir: join(f.db.dataRoot, 'vault'),
    }),
  });
  const call = (operation = 'vault.login-quarantine', caller: Actor = actor) =>
    invoke(operation as never, { referenceId: login.referenceId } as never, {
      kind: 'public',
      actor: caller,
    });
  // User Policy can use another pool member. Kill the exact Worker sent the Vault request.
  const { Worker } = await import('node:worker_threads');
  const postMessage = Worker.prototype.postMessage;
  let vaultWorker: NativeWorker | undefined;
  vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: NativeWorker,
    ...args: Parameters<NativeWorker['postMessage']>
  ) {
    if ((args[0] as { operation?: string } | undefined)?.operation === 'vault') vaultWorker = this;
    return Reflect.apply(postMessage, this, args);
  });
  return { ...f, actor, localUserId, login, call, vaultWorker: () => vaultWorker };
}

/** Arms only on the real Vault-family submission, after all awaited User Policy work. No private arm name is selected. */
function interceptLoginVault(f: Fixture, point: 1 | 2 | 3, holdReply = false) {
  const client = getControlStoreWorkerClient();
  const original = client.vault;
  let calls = 0;
  let beforeCommit = -1;
  let beforeSubmissions = -1;
  vi.spyOn(client, 'vault').mockImplementation((async (
    ...args: Parameters<typeof client.vault>
  ) => {
    calls++;
    if (calls === 1) {
      beforeCommit = f.commits();
      beforeSubmissions = f.submissions();
      arm(f, point, holdReply);
    }
    return Reflect.apply(original, client, args);
  }) as typeof client.vault);
  return {
    calls: () => calls,
    beforeCommit: () => beforeCommit,
    beforeSubmissions: () => beforeSubmissions,
  };
}

/** The public result cannot reveal physical timing; this gray-box check observes the actual native owner. */
describe('Login metadata native acknowledgement and currentness', () => {
  it('withholds operation success before FULL COMMIT and before its covering reply, then survives cold reopen', async () => {
    const f = await nativeLoginFixture();
    const boundary = interceptLoginVault(f, 2, true);
    f.db.sqlite.pragma('query_only = ON');
    const pending = f.start(() => f.call());
    try {
      await reached(f, pending);
      expect(Atomics.load(f.gate, 4)).toBe(2);
      expect(f.commits()).toBe(boundary.beforeCommit());
      expect(getVaultReference(f.db, f.login.referenceId)).toEqual(f.login);
      releaseNative(f.gate);
      await reached(f, pending, 'reply');
      const committed = getVaultReference(f.db, f.login.referenceId)!;
      expect(committed).toMatchObject({
        login: { quarantined: true },
        currentVersion: 1,
        status: 'active',
      });
      expect(f.commits()).toBe(boundary.beforeCommit() + 1);
      expect(pending.settled()).toBe(false);
      deliverReplies();
      expect(await pending.result).toEqual({
        ok: true,
        value: {
          referenceId: f.login.referenceId,
          provider: 'codex',
          status: 'active',
          currentVersion: 1,
          quarantined: true,
          observations: null,
        },
      });
      expect(boundary.calls()).toBe(1);
      expect(f.submissions() - boundary.beforeSubmissions()).toBe(1);
      await shutdownControlStoreWorkerClient();
      const cold = openCoreDb(f.db.dataRoot);
      try {
        expect(getVaultReference(cold, f.login.referenceId)).toEqual(committed);
      } finally {
        cold.sqlite.close();
      }
    } catch (failure) {
      // Failure-only evidence separates an early public success from an early refusal.
      // Capture the boundary before inspecting the already-settled real operation result.
      const settled = pending.settled();
      const diagnostic = {
        settled,
        gate: Array.from({ length: f.gate.length }, (_, index) => Atomics.load(f.gate, index)),
        vaultCalls: boundary.calls(),
        commits: { beforeVault: boundary.beforeCommit(), observed: f.commits() },
        submissions: { beforeVault: boundary.beforeSubmissions(), observed: f.submissions() },
        retainedQuarantined:
          getVaultReference(f.db, f.login.referenceId)?.login?.quarantined ?? null,
      };
      let outcome: unknown = { state: 'pending' };
      if (settled) {
        const actual = await pending.result;
        if (actual.ok) {
          const view = actual.value as unknown as Record<string, unknown> | null;
          outcome = {
            ok: true,
            view: {
              referenceId:
                view?.referenceId === f.login.referenceId ? f.login.referenceId : 'unexpected',
              provider: view?.provider === 'codex' ? 'codex' : 'unexpected',
              status:
                typeof view?.status === 'string' &&
                ['active', 'revoked', 'unbound'].includes(view.status)
                  ? view.status
                  : 'unexpected',
              currentVersion: Number.isSafeInteger(view?.currentVersion)
                ? view?.currentVersion
                : 'unexpected',
              quarantined: typeof view?.quarantined === 'boolean' ? view.quarantined : 'unexpected',
              observations: view?.observations === null ? null : 'unexpected',
            },
          };
        } else {
          const error = actual.error as { code?: unknown; status?: unknown } | null;
          outcome = {
            ok: false,
            error: {
              code:
                typeof error?.code === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(error.code)
                  ? error.code
                  : 'unavailable',
              status:
                typeof error?.status === 'number' &&
                Number.isInteger(error.status) &&
                error.status >= 100 &&
                error.status <= 599
                  ? error.status
                  : null,
            },
          };
        }
      }
      console.error(
        'Login acknowledgement failure diagnostic',
        JSON.stringify({ ...diagnostic, outcome })
      );
      throw failure;
    } finally {
      releaseNative(f.gate);
      deliverReplies();
      await pending.result;
    }
  });

  it('reports incomplete after physical commit with lost acknowledgement and never replays the mutation', async () => {
    const f = await nativeLoginFixture();
    const boundary = interceptLoginVault(f, 3);
    const pending = f.start(() => f.call());
    try {
      await reached(f, pending);
      const committed = getVaultReference(f.db, f.login.referenceId);
      expect(committed).toMatchObject({ login: { quarantined: true }, currentVersion: 1 });
      expect(Atomics.load(f.gate, 4)).toBe(2);
      expect(f.commits()).toBe(boundary.beforeCommit() + 1);
      const worker = f.vaultWorker();
      expect(worker).toBeDefined();
      await worker!.terminate();
      const outcome = await pending.result;
      expect(outcome.ok).toBe(false);
      if (outcome.ok) throw new Error('Lost Login acknowledgement returned success.');
      expect(outcome.error).toMatchObject({ status: 409 });
      expect(getVaultReference(f.db, f.login.referenceId)).toEqual(committed);
      expect(boundary.calls()).toBe(1);
      expect(f.submissions() - boundary.beforeSubmissions()).toBe(1);
    } finally {
      releaseNative(f.gate);
      deliverReplies();
      await pending.result;
    }
  });

  it.each([
    'requester-disabled',
    'token-revoked',
    'owner-changed',
    'version-changed',
    'reference-revoked',
    'reference-unbound',
  ] as const)(
    'rechecks exact captured authority after native FIFO admission (%s)',
    async (change) => {
      const f = await nativeLoginFixture();
      let actor: Actor = f.actor;
      let tokenId: string | undefined;
      if (change === 'token-revoked') {
        const token = createOpenKitAccessTokenRecord(f.db, {
          ownerUserId: f.actor.userId,
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: '2999-01-01T00:00:00.000Z',
        });
        tokenId = token.record.tokenId;
        actor = { kind: 'token', userId: f.actor.userId, tokenId, tokenScope: 'server-admin' };
      }
      const boundary = interceptLoginVault(f, 1);
      const pending = f.start(() => f.call('vault.login-quarantine', actor));
      try {
        await reached(f, pending);
        if (change === 'requester-disabled')
          f.db.sqlite.transaction(() => disableCanonicalUser(f.db, f.actor.userId))();
        else if (change === 'token-revoked') revokeOpenKitAccessTokenRecord(f.db, tokenId!);
        else if (change === 'owner-changed')
          f.fixtureSql('UPDATE vault_references SET user_id = ? WHERE reference_id = ?').run(
            f.localUserId,
            f.login.referenceId
          );
        else if (change === 'version-changed')
          f.fixtureSql(
            'UPDATE vault_references SET current_version = 2 WHERE reference_id = ?'
          ).run(f.login.referenceId);
        else if (change === 'reference-unbound')
          f.fixtureSql(
            "UPDATE vault_references SET status = 'unbound', current_version = 0 WHERE reference_id = ?"
          ).run(f.login.referenceId);
        else
          f.fixtureSql("UPDATE vault_references SET status = 'revoked' WHERE reference_id = ?").run(
            f.login.referenceId
          );
        const current = getVaultReference(f.db, f.login.referenceId);
        f.db.sqlite.pragma('query_only = ON');
        releaseNative(f.gate);
        const outcome = await pending.result;
        expect(outcome.ok).toBe(false);
        expect(getVaultReference(f.db, f.login.referenceId)).toEqual(current);
        expect(boundary.calls()).toBe(1);
        expect(f.submissions() - boundary.beforeSubmissions()).toBe(1);
      } finally {
        releaseNative(f.gate);
        deliverReplies();
        await pending.result;
      }
    }
  );
});

/** Additional metadata facts must remain current at the same real public-to-native crossing. */
describe('Login release retained lifecycle and metadata currentness', () => {
  it('refuses actual public release of a previously unbound Login without promoting or changing it', async () => {
    const f = await nativeLoginFixture();
    await f.call('vault.login-quarantine');
    const quarantined = getVaultReference(f.db, f.login.referenceId)!;
    expect(quarantined).toMatchObject({ status: 'active', login: { quarantined: true } });
    // There is no User Login import producer in this cut. Only this owner fixture injects unbound state after valid publication.
    f.fixtureSql(
      "UPDATE vault_references SET status = 'unbound', current_version = 0, backend_locator = NULL WHERE reference_id = ?"
    ).run(f.login.referenceId);
    const retained = getVaultReference(f.db, f.login.referenceId)!;
    expect(retained).toMatchObject({
      status: 'unbound',
      currentVersion: 0,
      backendLocator: null,
      login: { quarantined: true },
    });
    f.db.sqlite.pragma('query_only = ON');
    await expect(f.call('vault.login-release')).rejects.toHaveProperty('status');
    expect(getVaultReference(f.db, f.login.referenceId)).toEqual(retained);
  });

  it('refuses a captured release after another real public release changes quarantine first', async () => {
    const f = await nativeLoginFixture();
    await f.call('vault.login-quarantine');
    const client = getControlStoreWorkerClient();
    const original = client.vault;
    let captured = false;
    let calls = 0;
    let resume!: () => void;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    vi.spyOn(client, 'vault').mockImplementation((async (
      ...args: Parameters<typeof client.vault>
    ) => {
      calls++;
      if (calls === 1) {
        captured = true;
        await held;
      }
      return Reflect.apply(original, client, args);
    }) as typeof client.vault);
    const stale = f.start(() => f.call('vault.login-release'));
    try {
      // Hold the real crossing after selection; a second real owner request becomes the predecessor.
      // The original test deadline bounds this wait, as in the existing native instrument.
      while (!captured && !stale.settled()) await nextTurn();
      expect(captured).toBe(true);
      expect(stale.settled()).toBe(false);
      await expect(f.call('vault.login-release')).resolves.toMatchObject({ quarantined: false });
      const current = getVaultReference(f.db, f.login.referenceId);
      expect(current).toMatchObject({ login: { quarantined: false } });
      f.db.sqlite.pragma('query_only = ON');
      resume();
      expect((await stale.result).ok).toBe(false);
      expect(getVaultReference(f.db, f.login.referenceId)).toEqual(current);
      expect(calls).toBe(2);
    } finally {
      resume();
      await stale.result;
    }
  });

  it.each(['account-equality-changed', 'subtype-removed'] as const)(
    'refuses stale public release after native FIFO admission (%s)',
    async (change) => {
      const f = await nativeLoginFixture();
      await f.call('vault.login-quarantine');
      expect(getVaultReference(f.db, f.login.referenceId)).toMatchObject({
        login: { quarantined: true },
      });
      const boundary = interceptLoginVault(f, 1);
      const pending = f.start(() => f.call('vault.login-release'));
      try {
        await reached(f, pending);
        // Faults change only the newly selected metadata. Existing status/version/owner/credential tests remain primary.
        if (change === 'account-equality-changed')
          f.fixtureSql(
            'UPDATE vault_references SET login_account_id = ? WHERE reference_id = ?'
          ).run('synthetic-successor-equality', f.login.referenceId);
        else
          f.fixtureSql(
            'UPDATE vault_references SET login_provider = NULL, login_account_id = NULL, login_quarantined = NULL WHERE reference_id = ?'
          ).run(f.login.referenceId);
        const current = getVaultReference(f.db, f.login.referenceId);
        const retained = f.db.sqlite
          .prepare('SELECT * FROM vault_references WHERE reference_id = ?')
          .get(f.login.referenceId);
        f.db.sqlite.pragma('query_only = ON');
        releaseNative(f.gate);
        const outcome = await pending.result;
        expect(outcome.ok).toBe(false);
        expect(getVaultReference(f.db, f.login.referenceId)).toEqual(current);
        expect(
          f.db.sqlite
            .prepare('SELECT * FROM vault_references WHERE reference_id = ?')
            .get(f.login.referenceId)
        ).toEqual(retained);
        expect(boundary.calls()).toBe(1);
        expect(f.submissions() - boundary.beforeSubmissions()).toBe(1);
      } finally {
        releaseNative(f.gate);
        deliverReplies();
        await pending.result;
      }
    }
  );
});

import { createApp } from '../test-support/app.js';

/** Real public request/review and native User Login creation precede every armed storage fault. */
async function nativeLoginShareFixture(useAdminBearer = false) {
  const f = await fixture();
  const { allocateEntityId } = await import('@openkit/protocol');
  const { operationRequest } = await import('../test-support/operation-request.js');
  const { createVaultUnlockState } = await import('../vault/vault-unlock-state.js');
  const { FsStore } = await import('../lib/store.js');
  ensureLocalUser(f.db);
  const auth = createBetterAuth(f.db, { env: {} });
  const response = await auth.api.signUpEmail({
    body: {
      name: 'Native share owner',
      email: `${randomUUID()}@example.invalid`,
      password: randomUUID(),
    },
    asResponse: true,
  });
  expect(response.status).toBe(200);
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const authenticated = await auth.api.getSession({ headers: new Headers({ cookie }) });
  expect(authenticated).not.toBeNull();
  const user = authenticated!.user;
  const unlock = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(f.db.dataRoot, 'vault-share'),
  });
  unlock.unlock({ masterKey: Buffer.alloc(32, 23) });
  const store = new FsStore({ dataRoot: f.db.dataRoot });
  const localApp = createApp({
    coreDb: f.db,
    dataRoot: f.db.dataRoot,
    store,
    vaultUnlockState: unlock,
  });
  const ownerApp = createApp({
    coreDb: f.db,
    dataRoot: f.db.dataRoot,
    store,
    vaultUnlockState: unlock,
    mode: 'server',
    auth,
  });
  const send = (
    app: typeof localApp,
    operation: string,
    body: Record<string, unknown>,
    secret?: string
  ) =>
    app.request(
      ...operationRequest(
        operation as import('@openkit/app-api-schemas').OperationId,
        {},
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(app === ownerApp ? { cookie } : {}),
            ...(secret ? { authorization: `Bearer ${secret}` } : {}),
          },
          body: JSON.stringify(body),
        }
      )
    );
  const workspace = await send(localApp, 'workspace.create', {
    name: 'Native share target',
    requestId: randomUUID(),
  });
  expect(workspace.status).toBe(201);
  const workspaceId = (await workspace.json()).id as string;
  const invitationResponse = await send(localApp, 'workspace.invitation-create', {
    workspaceId,
    inviteeEmail: user.email,
    requestId: randomUUID(),
  });
  expect(invitationResponse.status).toBe(201);
  const { invitation } = await invitationResponse.json();
  expect(
    (
      await send(ownerApp, 'workspace.my-invitation-accept', {
        invitationId: invitation.invitationId,
        expectedRevision: invitation.revision,
        requestId: randomUUID(),
      })
    ).status
  ).toBe(200);
  const threadResponse = await send(ownerApp, 'thread.create', {
    workspaceId,
    name: 'Native exact share review',
    visibility: 'workspace',
    requestId: randomUUID(),
  });
  expect(threadResponse.status).toBe(200);
  const threadId = (await threadResponse.json()).id as string;
  const referenceId = allocateEntityId('vault');
  unlock.backend().store({
    referenceId,
    material: 'synthetic-native-share-material',
    metadata: { ownerScope: 'user', userId: user.id },
  });
  const reference = await createVaultReference(f.db, {
    referenceId,
    ownerScope: 'user',
    userId: user.id,
    displayName: 'Native share Login',
    secretKind: 'opaque',
    backendKind: 'encrypted-file',
    login: { provider: 'codex', accountId: 'synthetic-native-share-account', quarantined: false },
  });
  expect(reference).toMatchObject({
    status: 'active',
    currentVersion: 1,
    ownerScope: 'user',
    userId: user.id,
    login: { provider: 'codex' },
  });
  const terms = {
    referenceId,
    ownerScope: 'workspace',
    lifetime: 'workspace',
    injectionPath: 'runtime-token',
  };
  const raised = await send(ownerApp, 'vault.grant-request', {
    workspaceId,
    threadId,
    terms,
    requestId: randomUUID(),
  });
  expect(
    raised.status,
    'Expected feature baseline is unsupported runtime-token, after valid native Login setup'
  ).toBe(200);
  const request = await raised.json();
  const decidingToken = useAdminBearer
    ? createOpenKitAccessTokenRecord(f.db, {
        ownerUserId: user.id,
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2099-01-01T00:00:00.000Z',
      })
    : undefined;
  const reviewApp = decidingToken
    ? createApp({
        coreDb: f.db,
        dataRoot: f.db.dataRoot,
        store,
        vaultUnlockState: unlock,
        mode: 'server',
        auth: { api: { getSession: async () => null }, handler: async () => Response.json({}) },
      })
    : ownerApp;
  expect(
    (
      await send(
        reviewApp,
        'approval.respond',
        {
          workspaceId,
          threadId,
          turnId: request.raisingTurnId,
          approvalRequestId: request.approvalRequestId,
          decision: 'granted',
          requestId: randomUUID(),
        },
        decidingToken?.secret
      )
    ).status
  ).toBe(200);
  const issue = async () => {
    const response = await send(
      reviewApp,
      'vault.grant-issue',
      { workspaceId, threadId, approvalRequestId: request.approvalRequestId },
      decidingToken?.secret
    );
    return { status: response.status, body: await response.json() };
  };
  return { ...f, user, workspaceId, reference, request, unlock, decidingToken, issue };
}

// Accepted Vault publication plus Durable Control Store FULL ACK: reuse the actual existing
// native SQLite/reply instrument. No new private operation selector or returned-result double.
describe('User Login share native publication', () => {
  it('withholds success through FULL COMMIT and covering reply, then survives a cold Core read', async () => {
    const f = await nativeLoginShareFixture();
    const boundary = interceptLoginVault(f, 2, true);
    f.db.sqlite.pragma('query_only = ON');
    const pending = f.start(f.issue);
    try {
      await reached(f, pending);
      expect(Atomics.load(f.gate, 4)).toBe(2);
      expect(f.commits()).toBe(boundary.beforeCommit());
      expect(f.db.sqlite.prepare('SELECT * FROM vault_grants').all()).toEqual([]);
      releaseNative(f.gate);
      await reached(f, pending, 'reply');
      const rows = f.db.sqlite
        .prepare<[], { grant_id: string }>('SELECT grant_id FROM vault_grants')
        .all();
      expect(rows).toHaveLength(1);
      const committed = getVaultGrant(f.db, rows[0]!.grant_id)!;
      expect(committed).toMatchObject({
        vaultReferenceId: f.reference.referenceId,
        ownerScope: 'workspace',
        workspaceId: f.workspaceId,
        lifetime: 'workspace',
        allowedInjectionPaths: ['runtime-token'],
        approvalId: f.request.approvalRequestId,
      });
      expect(getVaultReference(f.db, f.reference.referenceId)).toEqual(f.reference);
      expect(pending.settled()).toBe(false);
      expect(f.commits()).toBe(boundary.beforeCommit() + 1);
      deliverReplies();
      expect(await pending.result).toMatchObject({
        ok: true,
        value: {
          status: 200,
          body: { grantId: committed.grantId, disposition: 'approved-executed' },
        },
      });
      await shutdownControlStoreWorkerClient();
      const cold = openCoreDb(f.db.dataRoot);
      try {
        expect(getVaultGrant(cold, committed.grantId)).toEqual(committed);
        expect(getVaultReference(cold, f.reference.referenceId)).toEqual(f.reference);
      } finally {
        cold.sqlite.close();
      }
    } finally {
      releaseNative(f.gate);
      deliverReplies();
      await pending.result;
      f.unlock.lock();
    }
  });

  it.each([
    'owner-disabled',
    'membership-removed',
    'version',
    'revoked',
    'unbound',
    'account',
    'ordinary',
    'token-revoked',
  ] as const)('rechecks %s after FIFO without a grant or fabricated success', async (change) => {
    const f = await nativeLoginShareFixture(change === 'token-revoked');
    interceptLoginVault(f, 1);
    const pending = f.start(f.issue);
    try {
      await reached(f, pending);
      if (change === 'owner-disabled')
        f.db.sqlite.transaction(() => disableCanonicalUser(f.db, f.user.id))();
      else if (change === 'token-revoked')
        revokeOpenKitAccessTokenRecord(f.db, f.decidingToken!.tokenId);
      else if (change === 'membership-removed') {
        const { getWorkspaceMember, leaveWorkspace } = await import('../workspace-sharing.js');
        const member = getWorkspaceMember(f.db, f.workspaceId, f.user.id);
        expect(member).toMatchObject({ status: 'active', userId: f.user.id });
        if (!member)
          throw new Error('The admitted Login owner must have a destination membership.');
        // Use the canonical non-owner leave transition, including its required removal timestamp.
        const removed = f.db.sqlite.transaction(() =>
          leaveWorkspace({
            coreDb: f.db,
            workspaceId: f.workspaceId,
            memberUserId: f.user.id,
            expectedRevision: member.revision,
          })
        )();
        expect(removed).toMatchObject({
          kind: 'removed',
          member: { status: 'removed', revision: member.revision + 1 },
        });
      } else if (change === 'version')
        f.fixtureSql(
          'UPDATE vault_references SET current_version = current_version + 1 WHERE reference_id = ?'
        ).run(f.reference.referenceId);
      else if (change === 'revoked')
        f.fixtureSql("UPDATE vault_references SET status = 'revoked' WHERE reference_id = ?").run(
          f.reference.referenceId
        );
      else if (change === 'unbound')
        f.fixtureSql(
          "UPDATE vault_references SET status = 'unbound', current_version = 0 WHERE reference_id = ?"
        ).run(f.reference.referenceId);
      else if (change === 'account')
        f.fixtureSql('UPDATE vault_references SET login_account_id = ? WHERE reference_id = ?').run(
          'synthetic-native-account-successor',
          f.reference.referenceId
        );
      else
        f.fixtureSql(
          'UPDATE vault_references SET login_provider = NULL, login_account_id = NULL, login_quarantined = NULL WHERE reference_id = ?'
        ).run(f.reference.referenceId);
      const current = getVaultReference(f.db, f.reference.referenceId);
      f.db.sqlite.pragma('query_only = ON');
      releaseNative(f.gate);
      const outcome = await pending.result;
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) throw outcome.error;
      expect(outcome.value.status).toBeGreaterThanOrEqual(400);
      expect(getVaultReference(f.db, f.reference.referenceId)).toEqual(current);
      expect(f.db.sqlite.prepare('SELECT * FROM vault_grants').all()).toEqual([]);
      expect(
        f.db.sqlite
          .prepare(
            "SELECT * FROM audit_events WHERE action = 'vault.grant-issue' AND outcome = 'succeeded'"
          )
          .all()
      ).toEqual([]);
      expect(f.db.sqlite.prepare('SELECT * FROM vault_injection_receipts').all()).toEqual([]);
    } finally {
      releaseNative(f.gate);
      await pending.result;
      f.unlock.lock();
    }
  });
});

/** Acquisition publication repeats current initiating authority in the actual native writer. */
describe('User Login reference creation authority fences', () => {
  it.each(['disabled-owner', 'revoked-administrator'] as const)(
    'refuses %s after native admission and before reference creation',
    async (change) => {
      const f = await nativeLoginFixture();
      let actor: Actor = f.actor;
      let tokenId: string | undefined;
      if (change === 'revoked-administrator') {
        const { record } = createOpenKitAccessTokenRecord(f.db, {
          ownerUserId: f.actor.userId,
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: '2999-01-01T00:00:00.000Z',
        });
        tokenId = record.tokenId;
        actor = { kind: 'token', userId: f.actor.userId, tokenId, tokenScope: 'server-admin' };
      }
      const nextReferenceId = allocateEntityId('vault');
      const input = {
        ...createInput(),
        referenceId: nextReferenceId,
        ownerScope: 'user' as const,
        backendKind: f.login.backendKind,
        userId: actor.userId,
        secretKind: 'codex-auth-json',
        login: f.login.login!,
        publicMutation: { actor },
      };
      const beforeCommits = f.commits();
      const beforeSubmissions = f.submissions();
      arm(f, 1);
      const pending = f.start(() => createVaultReference(f.db, input));
      try {
        await reached(f, pending);
        if (change === 'disabled-owner')
          expect(
            f.db.sqlite.transaction(() => disableCanonicalUser(f.db, actor.userId))()
          ).not.toBeNull();
        else
          expect(revokeOpenKitAccessTokenRecord(f.db, tokenId!)).toMatchObject({
            status: 'revoked',
          });
        f.db.sqlite.pragma('query_only = ON');
        releaseNative(f.gate);
        const outcome = await pending.result;
        expect(outcome.ok).toBe(false);
        if (outcome.ok) throw new Error('Current authority was lost before native publication.');
        expect(outcome.error).toBeInstanceOf(ControlStoreWorkerError);
        expect(outcome.error).toMatchObject({ commit: 'not-committed' });
        expect(getVaultReference(f.db, nextReferenceId)).toBeNull();
        expect(getVaultReference(f.db, f.login.referenceId)).toEqual(f.login);
        // The refusal rolls back that request's FULL transaction and does not commit.
        expect(f.commits()).toBe(beforeCommits);
        expect(f.submissions() - beforeSubmissions).toBe(1);
      } finally {
        releaseNative(f.gate);
        deliverReplies();
        await pending.result;
      }
    }
  );

  it('refuses a privileged initiating actor creating a Login for a different User', async () => {
    const f = await nativeLoginFixture();
    const actor: Actor = { kind: 'local', userId: f.localUserId };
    const input = {
      ...createInput(),
      referenceId: allocateEntityId('vault'),
      ownerScope: 'user' as const,
      backendKind: f.login.backendKind,
      userId: actor.userId,
      secretKind: 'codex-auth-json',
      login: f.login.login!,
      publicMutation: { actor },
    };
    f.db.sqlite.pragma('query_only = ON');
    const control = await createVaultReference(f.db, input);
    expect(control).toMatchObject({
      ownerScope: 'user',
      userId: actor.userId,
      login: f.login.login,
    });
    const foreignReferenceId = allocateEntityId('vault');
    expect(f.actor.userId).not.toBe(actor.userId);
    const beforeCommits = f.commits();
    const beforeSubmissions = f.submissions();
    const pending = f.start(() =>
      createVaultReference(f.db, {
        ...input,
        referenceId: foreignReferenceId,
        userId: f.actor.userId,
      })
    );
    const outcome = await pending.result;
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('Acquisition changed the initiating User owner.');
    expect(outcome.error).toBeInstanceOf(ControlStoreWorkerError);
    expect(outcome.error).toMatchObject({ commit: 'not-committed' });
    expect(getVaultReference(f.db, foreignReferenceId)).toBeNull();
    expect(getVaultReference(f.db, control.referenceId)).toEqual(control);
    expect(getVaultReference(f.db, f.login.referenceId)).toEqual(f.login);
    // The refusal rolls back that request's FULL transaction and does not commit.
    expect(f.commits()).toBe(beforeCommits);
    expect(f.submissions() - beforeSubmissions).toBe(1);
  });
});

describe('retained Login quota metadata codec boundary', () => {
  // The approved private projections extend retained metadata, not creation or quarantine authority.
  // These checks prove codec meaning only; they do not attest a native observation or a use grant.
  const login = {
    provider: 'codex',
    accountId: 'synthetic-codec-account',
    quarantined: false,
  };
  const observedAt = '2026-11-09T00:00:00.000Z';
  const observations = {
    state: 'available',
    windows: [
      {
        kind: 'primary',
        usedPercent: 2_147_483_647,
        durationMinutes: 525_600,
        resetsAt: observedAt,
      },
      { kind: 'secondary', usedPercent: 0, durationMinutes: null, resetsAt: null },
    ],
    source: 'native-read',
    observedAt,
    bindingId: 'b'.repeat(512),
    materialGeneration: Number.MAX_SAFE_INTEGER,
  };

  // Freeze F2: only retained JSON carries the format marker; SQL NULL still means unknown.
  it('reads retained v1 observations without changing their semantic or public shape', async () => {
    const f = await nativeLoginFixture();
    const row = f
      .fixtureSql('SELECT * FROM vault_references WHERE reference_id=?')
      .get(f.login.referenceId) as VaultReferenceRow;
    expect(row.login_observations_json).toBeNull();
    expect(isDeepStrictEqual(mapVaultReferenceRow(row), f.login)).toBe(true);
    expect(isDeepStrictEqual(getVaultReference(f.db, f.login.referenceId), f.login)).toBe(true);
    const retained = JSON.stringify({ ...observations, schemaVersion: 1 });
    // This owner-module input tests decoding only; it creates no native observation authority.
    const decoded = mapVaultReferenceRow({ ...row, login_observations_json: retained });
    expect(
      isDeepStrictEqual(decoded, { ...f.login, login: { ...f.login.login, observations } })
    ).toBe(true);
    expect(decoded.login?.observations).not.toHaveProperty('schemaVersion');
    expect(HarnessLoginObservationsSchema.safeParse(observations).success).toBe(true);
    expect(
      HarnessLoginObservationsSchema.safeParse({ ...observations, schemaVersion: 1 }).success
    ).toBe(false);
    expect(isDeepStrictEqual(getVaultReference(f.db, f.login.referenceId), f.login)).toBe(true);
    expect(
      f
        .fixtureSql('SELECT login_observations_json FROM vault_references WHERE reference_id=?')
        .get(f.login.referenceId)
    ).toEqual({ login_observations_json: null });
  });

  it.each(['missing', 'future', 'text', 'null', 'boolean', 'future-invalid-fields'] as const)(
    'refuses %s retained observation format before semantic decoding',
    async (marker) => {
      const f = await nativeLoginFixture();
      const row = f
        .fixtureSql('SELECT * FROM vault_references WHERE reference_id=?')
        .get(f.login.referenceId) as VaultReferenceRow;
      const retained: Record<string, unknown> = { ...observations };
      if (marker === 'future' || marker === 'future-invalid-fields') retained.schemaVersion = 2;
      else if (marker === 'text') retained.schemaVersion = '1';
      else if (marker === 'null') retained.schemaVersion = null;
      else if (marker === 'boolean') retained.schemaVersion = true;
      if (marker === 'future-invalid-fields') retained.state = 'unsupported-state';
      const text = JSON.stringify(retained);
      let failure: unknown;
      try {
        mapVaultReferenceRow({ ...row, login_observations_json: text });
      } catch (error) {
        failure = error;
      }
      expect(failure instanceof TypeError).toBe(true);
      expect(String(failure) === 'TypeError: Unsupported retained record format.').toBe(true);
      expect(String(failure).includes(login.accountId)).toBe(false);
      expect(isDeepStrictEqual(getVaultReference(f.db, f.login.referenceId), f.login)).toBe(true);
      expect(
        f
          .fixtureSql('SELECT login_observations_json FROM vault_references WHERE reference_id=?')
          .get(f.login.referenceId)
      ).toEqual({ login_observations_json: null });
    }
  );

  it('keeps a legacy Login without observations usable', () => {
    expect(HarnessLoginMetadataSchema.safeParse(login).success).toBe(true);
  });

  // #604 format only: no producer writes this column; SQL NULL means Core is the writer.
  const gatewayWriter = {
    generation: Number.MAX_SAFE_INTEGER,
    mode: 'gateway',
    holder: 'r'.repeat(4096),
    state: 'pending',
  } as const;

  it('reads an absent credential writer as Core without changing the record', async () => {
    const f = await nativeLoginFixture();
    const row = f
      .fixtureSql('SELECT * FROM vault_references WHERE reference_id=?')
      .get(f.login.referenceId) as VaultReferenceRow;
    expect(row.credential_writer_json).toBeNull();
    const decoded = mapVaultReferenceRow(row);
    expect(decoded).not.toHaveProperty('credentialWriter');
    expect(isDeepStrictEqual(decoded, f.login)).toBe(true);
    expect(vaultCredentialWriterOf(decoded)).toEqual({
      generation: 0,
      mode: 'core',
      holder: null,
      state: 'active',
    });
    expect(decodeVaultCredentialWriterJson(null)).toBe(CORE_VAULT_CREDENTIAL_WRITER);
    expect(Object.isFrozen(CORE_VAULT_CREDENTIAL_WRITER)).toBe(true);
  });

  it.each([
    ['core', { generation: 1, mode: 'core', holder: null, state: 'active' }],
    ['gateway pending', gatewayWriter],
    ['gateway active', { ...gatewayWriter, generation: 2, state: 'active' }],
    ['gateway fenced', { ...gatewayWriter, generation: 3, state: 'fenced' }],
  ] as const)('reads a retained v1 %s writer without its marker', async (_name, writer) => {
    const f = await nativeLoginFixture();
    const row = f
      .fixtureSql('SELECT * FROM vault_references WHERE reference_id=?')
      .get(f.login.referenceId) as VaultReferenceRow;
    // Owner-module decoding only; the canonical row keeps NULL.
    const decoded = mapVaultReferenceRow({
      ...row,
      credential_writer_json: JSON.stringify({ ...writer, schemaVersion: 1 }),
    });
    expect(isDeepStrictEqual(decoded, { ...f.login, credentialWriter: writer })).toBe(true);
    expect(decoded.credentialWriter).not.toHaveProperty('schemaVersion');
    expect(vaultCredentialWriterOf(decoded)).toEqual(writer);
    expect(VaultReferenceRecordSchema.parse(decoded)).toEqual(decoded);
    expect(
      f
        .fixtureSql('SELECT credential_writer_json FROM vault_references WHERE reference_id=?')
        .get(f.login.referenceId)
    ).toEqual({ credential_writer_json: null });
  });

  it.each(['missing', 'future', 'text', 'null', 'boolean', 'future-invalid-fields'] as const)(
    'refuses %s retained credential writer format before semantic decoding',
    async (marker) => {
      const f = await nativeLoginFixture();
      const row = f
        .fixtureSql('SELECT * FROM vault_references WHERE reference_id=?')
        .get(f.login.referenceId) as VaultReferenceRow;
      const retained: Record<string, unknown> = { ...gatewayWriter };
      if (marker === 'future' || marker === 'future-invalid-fields') retained.schemaVersion = 2;
      else if (marker === 'text') retained.schemaVersion = '1';
      else if (marker === 'null') retained.schemaVersion = null;
      else if (marker === 'boolean') retained.schemaVersion = true;
      if (marker === 'future-invalid-fields') retained.mode = 'harness';
      let failure: unknown;
      try {
        mapVaultReferenceRow({ ...row, credential_writer_json: JSON.stringify(retained) });
      } catch (error) {
        failure = error;
      }
      expect(failure instanceof TypeError).toBe(true);
      expect(String(failure)).toBe('TypeError: Unsupported retained record format.');
    }
  );

  it.each([
    ['core with a holder', { generation: 1, mode: 'core', holder: 'r', state: 'active' }],
    ['core pending', { generation: 1, mode: 'core', holder: null, state: 'pending' }],
    ['core fenced', { generation: 1, mode: 'core', holder: null, state: 'fenced' }],
    ['core generation 0', { generation: 0, mode: 'core', holder: null, state: 'active' }],
    ['gateway without a holder', { ...gatewayWriter, holder: null }],
    ['gateway empty holder', { ...gatewayWriter, holder: '' }],
    ['gateway oversized holder', { ...gatewayWriter, holder: 'r'.repeat(4097) }],
    ['gateway control holder', { ...gatewayWriter, holder: 'r\n' }],
    ['gateway generation 0', { ...gatewayWriter, generation: 0 }],
    ['negative generation', { ...gatewayWriter, generation: -1 }],
    ['fractional generation', { ...gatewayWriter, generation: 1.5 }],
    ['unsafe generation', { ...gatewayWriter, generation: Number.MAX_SAFE_INTEGER + 1 }],
    ['text generation', { ...gatewayWriter, generation: '1' }],
    ['harness mode', { ...gatewayWriter, mode: 'harness' }],
    ['unknown state', { ...gatewayWriter, state: 'transferring' }],
    ['retired expiresAt member', { ...gatewayWriter, expiresAt: null }],
    ['unknown member', { ...gatewayWriter, account: 'x' }],
    ['missing state', { generation: 1, mode: 'gateway', holder: 'r' }],
    ['missing mode', { generation: 1, holder: null, state: 'active' }],
  ] as const)('refuses an illegal retained writer: %s', async (_name, writer) => {
    const f = await nativeLoginFixture();
    const row = f
      .fixtureSql('SELECT * FROM vault_references WHERE reference_id=?')
      .get(f.login.referenceId) as VaultReferenceRow;
    expect(() =>
      mapVaultReferenceRow({
        ...row,
        credential_writer_json: JSON.stringify({ ...writer, schemaVersion: 1 }),
      })
    ).toThrow(new Error('Invalid retained Vault credential writer.'));
  });

  it.each(['', 'not-json', '[]', '1', 'null'])(
    'refuses non-object retained writer text %j',
    async (text) => {
      const f = await nativeLoginFixture();
      const row = f
        .fixtureSql('SELECT * FROM vault_references WHERE reference_id=?')
        .get(f.login.referenceId) as VaultReferenceRow;
      expect(() => mapVaultReferenceRow({ ...row, credential_writer_json: text })).toThrow();
    }
  );

  it.each(['unknown', 'available', 'exhausted'])(
    'admits the retained %s state with its exact bounded private fields',
    (state) => {
      // State comes from ordinaryUsageAllowed, independently of window percentages or reset hints.
      expect(
        HarnessLoginMetadataSchema.safeParse({
          ...login,
          observations: {
            ...observations,
            state,
            windows: state === 'unknown' ? [] : observations.windows,
          },
        }).success
      ).toBe(true);
    }
  );

  it('refuses quota fields outside the approved numeric, text and window bounds', () => {
    const primary = observations.windows[0];
    const invalid = [
      { ...observations, windows: [{ ...primary, usedPercent: -1 }] },
      { ...observations, windows: [{ ...primary, usedPercent: 2_147_483_648 }] },
      { ...observations, windows: [{ ...primary, usedPercent: 0.5 }] },
      { ...observations, windows: [{ ...primary, durationMinutes: 0 }] },
      { ...observations, windows: [{ ...primary, durationMinutes: 525_601 }] },
      { ...observations, windows: [{ ...primary, durationMinutes: 1.5 }] },
      { ...observations, windows: [{ ...primary, resetsAt: '2026-11-09T00:00:00Z' }] },
      { ...observations, observedAt: '2026-11-09T00:00:00Z' },
      { ...observations, bindingId: '' },
      { ...observations, bindingId: 'b'.repeat(513) },
      { ...observations, bindingId: 'binding\n' },
      { ...observations, bindingId: 'binding\r' },
      { ...observations, bindingId: 'binding\0' },
      { ...observations, materialGeneration: 0 },
      { ...observations, materialGeneration: Number.MAX_SAFE_INTEGER + 1 },
      { ...observations, materialGeneration: 1.5 },
      { ...observations, windows: [...observations.windows, primary] },
      { ...observations, windows: [primary, primary] },
    ];
    for (const value of invalid) {
      expect(HarnessLoginMetadataSchema.safeParse({ ...login, observations: value }).success).toBe(
        false
      );
    }
  });

  it('refuses unknown meanings and secret or provider payload fields before stripping', () => {
    const invalid = [
      { ...observations, state: 'healthy' },
      { ...observations, source: 'notification' },
      { ...observations, windows: [{ ...observations.windows[0], kind: 'other' }] },
      { ...observations, accessToken: 'synthetic-not-material' },
      { ...observations, accountId: login.accountId },
      { ...observations, windows: [{ ...observations.windows[0], limitName: 'untrusted' }] },
      { ...observations, observedAt: undefined },
      { ...observations, bindingId: undefined },
      { ...observations, materialGeneration: undefined },
    ];
    for (const value of invalid) {
      expect(HarnessLoginMetadataSchema.safeParse({ ...login, observations: value }).success).toBe(
        false
      );
    }
  });

  it('does not let reference creation submit retained observations', async () => {
    const f = await nativeLoginFixture();
    const record = {
      referenceId: f.login.referenceId,
      ownerScope: f.login.ownerScope,
      userId: f.login.userId,
      workspaceId: f.login.workspaceId,
      displayName: f.login.displayName,
      secretKind: f.login.secretKind,
      backendKind: f.login.backendKind,
      backendLocator: f.login.backendLocator,
      login: f.login.login,
      publicMutation: { actor: f.actor },
    };
    expect(ControlVaultInputSchema.safeParse({ kind: 'reference-create', record }).success).toBe(
      true
    );
    expect(
      ControlVaultInputSchema.safeParse({
        kind: 'reference-create',
        record: { ...record, login: { ...f.login.login, observations } },
      }).success
    ).toBe(false);
    expect(
      ControlVaultInputSchema.safeParse({
        kind: 'reference-create',
        record: { ...record, observations },
      }).success
    ).toBe(false);
  });

  it('keeps quarantine authority separate from observations in its retained reference snapshot', async () => {
    const f = await nativeLoginFixture();
    const record = {
      referenceId: f.login.referenceId,
      quarantined: true,
      publicMutation: { actor: f.actor, reference: f.login },
    };
    expect(
      ControlVaultInputSchema.safeParse({ kind: 'reference-login-state', record }).success
    ).toBe(true);
    expect(
      ControlVaultInputSchema.safeParse({
        kind: 'reference-login-state',
        record: { ...record, observations },
      }).success
    ).toBe(false);
    expect(
      ControlVaultInputSchema.safeParse({
        kind: 'reference-login-state',
        record: {
          ...record,
          publicMutation: { ...record.publicMutation, observations },
        },
      }).success
    ).toBe(false);
    expect(
      ControlVaultInputSchema.safeParse({
        kind: 'reference-login-state',
        record: {
          ...record,
          publicMutation: {
            ...record.publicMutation,
            reference: { ...f.login, login: { ...f.login.login, observations } },
          },
        },
      }).success
    ).toBe(true);
  });
});

// A completion receipt cannot be created from a User Login plan without native binding proof.
// Owners: core/vault.md Injection Contract and Lifecycle And Failure Semantics;
// legacy:docs/specs/20260703-vault_secret_injection.md Harness Subscription Logins.
describe('User Login native receipt proof', () => {
  // Vault lifecycle: worker Login generation cannot publish without current owner authority.
  it('refuses to advance a Login generation without a current Policy owner (B-5)', async () => {
    const f = await nativeLoginFixture();
    await expect(
      getControlStoreWorkerClient().vault(f.db, 'reference-advance', {
        referenceId: f.login.referenceId,
        currentVersion: f.login.currentVersion + 1,
        expectedWriterGeneration: vaultCredentialWriterOf(f.login).generation,
      })
    ).rejects.toMatchObject({ code: 'precondition', commit: 'not-committed' });
    expect(getVaultReference(f.db, f.login.referenceId)).toEqual(f.login);
  });

  it('refuses a canonical User Codex Login receipt without loginBinding at the native writer', async () => {
    const f = await nativeLoginShareFixture();
    try {
      const issued = await f.issue();
      expect(issued.status).toBe(200);
      expect(issued.body).toMatchObject({ disposition: 'approved-executed' });
      const grant = getVaultGrant(f.db, issued.body.grantId);
      expect(grant).not.toBeNull();
      if (!grant) throw new Error('Reviewed Login grant was not published.');
      expect(grant).toMatchObject({
        issuance: 'target',
        vaultReferenceId: f.reference.referenceId,
        ownerScope: 'workspace',
        workspaceId: f.workspaceId,
        allowedInjectionPaths: ['runtime-token'],
        approvalId: f.request.approvalRequestId,
      });
      // Read the family through the stored grant, not eligibility or a secret-kind heuristic.
      expect(getVaultReference(f.db, grant.vaultReferenceId)).toMatchObject({
        referenceId: f.reference.referenceId,
        ownerScope: 'user',
        userId: f.user.id,
        login: { provider: 'codex' },
      });

      // A real metadata Session supplies receipt actor linkage without claiming an
      // AEP, accepted runtime, physical Login completion or an installed handler.
      const { FsStore } = await import('../lib/store.js');
      const store = new FsStore({ dataRoot: f.db.dataRoot });
      const thread = await store.createThread(f.workspaceId, 'Unproven Login receipt');
      const timestamp = new Date().toISOString();
      const session = await store.createAgentSession({
        id: allocateEntityId('as'),
        workspaceId: f.workspaceId,
        threadId: thread.id,
        agentId: 'agent_codex_host',
        status: 'ready',
        message: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      expect(store.getAgentSession(session.id)).toEqual(session);
      expect(session.environmentPackageSnapshotId).toBeNull();
      expect(session.nativeHandleDigest).toBeNull();
      const plan = await createVaultInjectionPlan(f.db, {
        planId: 'plan_native_user_login_without_proof',
        grantId: grant.grantId,
        injectionVisibility: 'runtime-token',
        expirationBehavior: 'Deny expired use.',
        revocationBehavior: 'Close the affected binding.',
        redactionRule: 'Exclude material.',
        backendCapabilityRequirement: 'runtime-token',
      });
      expect(getVaultInjectionPlan(f.db, plan.planId)).toEqual(plan);
      expect(plan).toMatchObject({
        grantId: grant.grantId,
        injectionVisibility: 'runtime-token',
        status: 'active',
      });
      expect(listVaultInjectionReceipts(f.db)).toEqual([]);
      const attemptedReceipt = {
        receiptId: 'receipt_native_user_login_without_proof',
        planId: plan.planId,
        grantId: grant.grantId,
        agentSessionId: session.id,
        backendSummary: 'Attempted Login receipt without native binding proof.',
        injectedAt: timestamp,
        expiresAt: grant.expiresAt,
        revocationStatus: 'active' as const,
      };
      expect(
        ControlVaultInputSchema.safeParse({
          kind: 'receipt-create',
          record: attemptedReceipt,
        }).success
      ).toBe(true);

      const { Worker } = await import('node:worker_threads');
      const posted = vi.spyOn(Worker.prototype, 'postMessage');
      const beforeSubmissions = f.submissions();
      const beforeCommits = f.commits();
      const pending = f.start(() =>
        getControlStoreWorkerClient().vault(f.db, 'receipt-create', attemptedReceipt)
      );
      const outcome = await pending.result;
      const targetFrames = posted.mock.calls.filter(
        ([value]) =>
          isControlWorkerRequest(value) &&
          value.operation === 'vault' &&
          value.input.kind === 'receipt-create' &&
          value.input.record.receiptId === attemptedReceipt.receiptId
      );
      expect(targetFrames).toHaveLength(1);
      const target = targetFrames[0]![0];
      expect(isControlWorkerRequest(target)).toBe(true);
      if (
        !isControlWorkerRequest(target) ||
        target.operation !== 'vault' ||
        target.input.kind !== 'receipt-create'
      ) {
        throw new Error('The original receipt command was not posted to native.');
      }
      expect(target.database).toBe(
        `core:${nativeProductScope(f.db.dataRoot, { kind: 'server' }).path}`
      );
      expect(target.input.record).not.toHaveProperty('loginBinding');
      expect(target.input.record).toMatchObject(attemptedReceipt);
      expect(f.submissions() - beforeSubmissions).toBe(1);
      // The native refusal rolls back that request's FULL transaction and does not commit.
      expect(f.commits()).toBe(beforeCommits);
      // Keep the persisted-state observations visible under the parent's permissive
      // guard fault: actual accepted receipt publication must make this same test fail.
      expect.soft(getVaultInjectionReceipt(f.db, attemptedReceipt.receiptId)).toBeNull();
      expect.soft(listVaultInjectionReceipts(f.db)).toEqual([]);
      expect(outcome).toMatchObject({
        ok: false,
        error: { code: 'precondition', commit: 'not-committed' },
      });
      if (outcome.ok)
        throw new Error('Native accepted a User Login receipt without binding proof.');
      expect(outcome.error).toBeInstanceOf(ControlStoreWorkerError);
    } finally {
      f.unlock.lock();
    }
  });
});
