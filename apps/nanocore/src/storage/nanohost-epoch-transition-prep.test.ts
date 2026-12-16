import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import { prepareNanoHostRuntimeTargetTransition } from './nanohost-epoch-transition-prep.js';
import { RuntimeTargetRefusal } from './runtime-target-codecs.js';

const EPOCH_B = 'hepoch_019af584-0001-7abc-8123-456789abcdef';
const OBSERVED_AT = '2026-12-16T00:00:00.000Z';

function openMigratedNanoHostDb() {
  const sqlite = new Database(':memory:');
  onTestFinished(() => {
    if (sqlite.open) sqlite.close();
  });
  migrate(drizzle(sqlite), {
    migrationsFolder: fileURLToPath(new URL('../../drizzle/extensions/nanohost/', import.meta.url)),
  });
  return sqlite;
}

function insertRuntimeTarget(
  sqlite: Database.Database,
  overrides: {
    targetId?: string;
    identityId?: string;
    deploymentId?: string;
    connectionGeneration?: number;
    predecessorFenced?: 0 | 1;
    ready?: 0 | 1;
    freshEmpty?: 0 | 1;
    physicalEpoch?: string | null;
    lifecycleState?: 'Online' | 'Unreachable' | 'Fenced';
    reattachPending?: 0 | 1;
    vaultEpochFenceJson?: string | null;
  } = {}
) {
  sqlite
    .prepare(
      `INSERT INTO nanohost_runtime_targets
        (target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
         ready, fresh_empty, physical_epoch, observed_at, slot_count, lifecycle_state,
         reattach_pending, vault_epoch_fence_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
    )
    .run(
      overrides.targetId ?? 'fixture-target',
      overrides.identityId ?? 'fixture-identity',
      overrides.deploymentId ?? 'fixture-deployment',
      overrides.connectionGeneration ?? 1,
      overrides.predecessorFenced ?? 1,
      overrides.ready ?? 0,
      overrides.freshEmpty ?? 0,
      overrides.physicalEpoch ?? null,
      OBSERVED_AT,
      overrides.lifecycleState ?? 'Unreachable',
      overrides.reattachPending ?? 0,
      overrides.vaultEpochFenceJson ?? null
    );
}

describe('prepareNanoHostRuntimeTargetTransition refusals', () => {
  it('refuses a restart transition when multiple configured RuntimeTargets exist', () => {
    const sqlite = openMigratedNanoHostDb();
    insertRuntimeTarget(sqlite, { targetId: 'fixture-target-a' });
    insertRuntimeTarget(sqlite, { targetId: 'fixture-target-b' });

    const run = () =>
      prepareNanoHostRuntimeTargetTransition(
        sqlite,
        { kind: 'restart', observedAt: OBSERVED_AT },
        'occ-restart-multiple-targets'
      );

    expect(run).toThrow(RuntimeTargetRefusal);
    expect(run).toThrow('NanoHost restart found multiple configured RuntimeTargets.');
  });

  it('refuses a lease-expired transition when an unapplied epoch retirement contradicts the current target', () => {
    const sqlite = openMigratedNanoHostDb();
    insertRuntimeTarget(sqlite, {
      connectionGeneration: 8,
      ready: 1,
      freshEmpty: 1,
      physicalEpoch: EPOCH_B,
      lifecycleState: 'Online',
      vaultEpochFenceJson: JSON.stringify({
        schemaVersion: 1,
        placement: {
          deploymentId: 'fixture-deployment',
          runtimeTargetId: 'fixture-target',
          physicalEpoch: EPOCH_B,
          generation: '8',
        },
        intent: null,
        receipt: null,
      }),
    });

    const run = () =>
      prepareNanoHostRuntimeTargetTransition(
        sqlite,
        { kind: 'lease-expired', targetId: 'fixture-target', observedAt: OBSERVED_AT },
        'occ-retiring-target-contradiction'
      );

    expect(run).toThrow(RuntimeTargetRefusal);
    expect(run).toThrow('NanoHost epoch retirement contradicts the current target.');
  });

  it('refuses an allocate transition whose identity or deployment conflicts with the durable target', () => {
    const sqlite = openMigratedNanoHostDb();
    insertRuntimeTarget(sqlite, {
      identityId: 'fixture-identity',
      deploymentId: 'fixture-deployment',
      connectionGeneration: 1,
    });

    const run = () =>
      prepareNanoHostRuntimeTargetTransition(
        sqlite,
        {
          kind: 'allocate',
          targetId: 'fixture-target',
          identityId: 'conflicting-identity',
          deploymentId: 'fixture-deployment',
          observedAt: OBSERVED_AT,
          slotCount: 1,
        },
        'occ-identity-conflict'
      );

    expect(run).toThrow(RuntimeTargetRefusal);
    expect(run).toThrow('NanoHost RuntimeTarget transition identity or deployment conflicts.');
  });

  it('refuses an allocate transition when the durable connection generation is at MAX_SAFE_INTEGER', () => {
    const sqlite = openMigratedNanoHostDb();
    insertRuntimeTarget(sqlite, {
      connectionGeneration: Number.MAX_SAFE_INTEGER,
    });

    const run = () =>
      prepareNanoHostRuntimeTargetTransition(
        sqlite,
        {
          kind: 'allocate',
          targetId: 'fixture-target',
          identityId: 'fixture-identity',
          deploymentId: 'fixture-deployment',
          observedAt: OBSERVED_AT,
          slotCount: 1,
        },
        'occ-generation-overflow'
      );

    expect(run).toThrow(RuntimeTargetRefusal);
    expect(run).toThrow('NanoHost RuntimeTarget connection generation overflow.');
  });

  it('refuses a close transition whose closed generation exceeds the durable high-water mark', () => {
    const sqlite = openMigratedNanoHostDb();
    insertRuntimeTarget(sqlite, {
      connectionGeneration: 4,
      ready: 1,
      freshEmpty: 1,
      physicalEpoch: EPOCH_B,
      lifecycleState: 'Online',
    });

    const run = () =>
      prepareNanoHostRuntimeTargetTransition(
        sqlite,
        {
          kind: 'close',
          targetId: 'fixture-target',
          closedGeneration: 5,
          authoritativeGeneration: null,
          observedAt: OBSERVED_AT,
        },
        'occ-close-high-water'
      );

    expect(run).toThrow(RuntimeTargetRefusal);
    expect(run).toThrow('NanoHost RuntimeTarget close generation exceeds durable high-water.');
  });

  it('refuses a lease-expired transition when durable target readiness facts conflict', () => {
    const sqlite = openMigratedNanoHostDb();
    insertRuntimeTarget(sqlite, {
      connectionGeneration: 4,
      ready: 1,
      freshEmpty: 1,
      physicalEpoch: null,
      lifecycleState: 'Online',
    });

    const run = () =>
      prepareNanoHostRuntimeTargetTransition(
        sqlite,
        { kind: 'lease-expired', targetId: 'fixture-target', observedAt: OBSERVED_AT },
        'occ-readiness-facts-conflict'
      );

    expect(run).toThrow(RuntimeTargetRefusal);
    expect(run).toThrow('NanoHost RuntimeTarget readiness facts conflict.');
  });
});
