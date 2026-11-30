// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { readRuntimeCleanupView } from '../runtime/administrator-cleanup-view.js';
import { requireHarnessLoginBinding } from '../runtime/harness-login-authority.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import { WorkerGovernanceTurnExecutor } from '../runtime/worker-governance-turn-executor.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { ControlCoreJournalInputSchema } from './core-journal-codecs.js';
import { openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';
import { createNanoHostCoreReads } from './nanohost-core-reads.js';

/** Uses both actual baselines, with no Host, invented runtime rows or database mocks. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-origin-epoch-readers-'));
  const coreDb = openCoreDb(root);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const native = openNanoHostTestOwner();
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { coreDb, userId, native };
}

it('reads all empty cleanup sources against the real Native baseline without a target fixture', () => {
  const f = fixture();
  const result = readRuntimeCleanupView({
    coreDb: f.coreDb,
    actor: { kind: 'local', userId: f.userId },
    nanoHostCleanupOwner: { state: 'ready', value: f.native.storage.owner },
    now: new Date('2026-10-01T00:00:00.000Z'),
    maxEntries: 10,
    maxBytes: 16_384,
  });
  expect(result.items).toEqual([]);
  expect(result.incomplete).toBe(false);
  expect(result.sources).toHaveLength(5);
  expect(
    result.sources.every((source) => source.availability === 'available' && !source.incomplete)
  ).toBe(true);
});

it('returns the normal missing Login binding refusal after executing the baseline join', () => {
  const f = fixture();
  expect(() =>
    requireHarnessLoginBinding(
      f.coreDb,
      {
        workspaceId: 'missing-workspace',
        threadId: 'missing-thread',
        agentSessionId: 'missing-session',
        agentSessionRuntimeBindingId: 'missing-binding',
        packageSnapshotId: 'missing-package',
        turnId: 'missing-turn',
        leaseId: 'missing-lease',
        turnSequence: 0,
        runtimeTargetId: 'missing-target',
        physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000001',
        connectionGeneration: 1,
      },
      new Date().toISOString(),
      { sqlite: f.native.sqlite }
    )
  ).toThrow('Native Login consumer binding is unavailable.');
});

it('reads a missing resident through the existing Core projection against the baseline', () => {
  const f = fixture();
  expect(createNanoHostCoreReads(f.native.storage.owner).readResident('missing-binding')).toEqual({
    state: 'ready',
    value: null,
  });
});

it('fences missing resident carriage through the actual admitted Core and Native owner', async () => {
  const f = fixture();
  const admitted = await openAdmittedTestNanoHost(f.coreDb);
  expect(admitted.state).toBe('ready');
  if (admitted.state !== 'ready' || !admitted.value.owner.releaseRefusal)
    throw new Error('The real release-refusal owner is unavailable.');
  await expect(
    admitted.value.owner.releaseRefusal.withCarriage(
      'missing-integration',
      'missing-binding',
      (fenced) => fenced
    )
  ).resolves.toBe(true);
});

it('accepts canonical refusal input and holds missing or wrong-Epoch Sandbox authority', async () => {
  const f = fixture();
  const epoch = 'hepoch_00000000-0000-7000-8000-000000000001';
  const observed = await recordTestNativeRuntimeTarget(f.coreDb, 'epoch-reader-target', {
    identityId: testEntityId('host', 'epoch-reader-target'),
    physicalEpoch: epoch,
  });
  const admitted = await openAdmittedTestNanoHost(f.coreDb);
  if (admitted.state !== 'ready' || !admitted.value.owner.releaseRefusal)
    throw new Error('The real release-refusal owner is unavailable.');
  const input = {
    kind: 'sandbox-release-refusal' as const,
    sandboxBindingRef: 'missing-binding',
    integrationBindingRef: 'missing-integration',
    target: {
      targetId: observed.targetId,
      identityId: observed.identityId,
      deploymentId: observed.deploymentId,
      connectionGeneration: observed.connectionGeneration,
      physicalEpoch: epoch,
    },
  };
  expect(ControlCoreJournalInputSchema.safeParse(input).success).toBe(true);
  expect(
    ControlCoreJournalInputSchema.safeParse({
      ...input,
      target: { ...input.target, physicalEpoch: 'a'.repeat(64) },
    }).success
  ).toBe(false);
  await expect(admitted.value.owner.releaseRefusal.record(input)).rejects.toMatchObject({
    domain: {
      operation: 'core-journal',
      message: 'Sandbox release refusal has no exact current binding.',
    },
  });
  await expect(
    admitted.value.owner.releaseRefusal.record({
      ...input,
      target: { ...input.target, physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000002' },
    })
  ).rejects.toMatchObject({
    domain: {
      operation: 'core-journal',
      message: 'Sandbox release refusal has no current Host authority.',
    },
  });
});

it('enumerates an empty containment boundary without contacting a backend', async () => {
  const f = fixture();
  const store = await createDemoStore({ dataRoot: f.coreDb.dataRoot });
  const unexpectedEffect = (): never => {
    throw new Error('An empty containment read must not contact a backend.');
  };
  const backend: WorkerGovernanceBackend = {
    id: 'nanohost',
    describeCapabilities: unexpectedEffect,
    validatePackage: unexpectedEffect,
    planSession: unexpectedEffect,
    cleanupSession: unexpectedEffect,
    materialize: unexpectedEffect,
    prepareLaunch: unexpectedEffect,
    update: unexpectedEffect,
    collectEvidence: unexpectedEffect,
    collectTranscript: unexpectedEffect,
    collectWorkspaceChanges: unexpectedEffect,
    submit: unexpectedEffect,
    inspect: unexpectedEffect,
    cancel: unexpectedEffect,
    release: unexpectedEffect,
  };
  const executor = new WorkerGovernanceTurnExecutor({
    coreDb: f.coreDb,
    backend,
    readNanoHostEnvironment: f.native.storage.owner.read,
  });
  await expect(
    executor.revokeCredentialBindings(store, ['as_00000000-0000-7000-8000-000000000001'])
  ).resolves.toBeUndefined();
});
