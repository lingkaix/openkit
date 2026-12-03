import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { expect, it, vi } from 'vitest';
import {
  getCommandRequestRecordFromDb,
  insertNanoHostEpochFenceReservation,
  inspectNanoHostEpochFenceReceipt,
  readCommandRequestRecordsFromSqlite,
  readNanoHostEpochFenceRecord,
  vaultEpochFenceOccurrence,
} from './command-request-records.js';
import { openCoreDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import type { NanoHostEpochInvalidation } from './nanohost-port.js';
import { storageRequestId } from './storage-owner.js';
import {
  applyControlVault,
  fenceNanoHostEpochInDb,
  reserveVaultEpochFenceInDb,
} from './vault-native.js';
import {
  getVaultInjectionReceipt,
  NanoHostEpochInvalidationSchema,
  requireVaultReference,
  vaultCredentialWriterOf,
} from './vault-native-codecs.js';

vi.mock('node:worker_threads', async (load) => ({
  ...(await load<typeof import('node:worker_threads')>()),
  isMainThread: false,
}));

it('admits only bare digests at the epoch fence input boundary', () => {
  const placement = {
    deploymentId: 'test-deployment',
    runtimeTargetId: 'original-target',
    physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000001',
    generation: '1',
  };
  const occurrence = vaultEpochFenceOccurrence(placement);
  const target = {
    runtimeTargetId: placement.runtimeTargetId,
    physicalEpoch: placement.physicalEpoch,
    holderReceiptIds: [],
  };
  const inputDigest = sha256CanonicalJson(target);
  const intent = {
    ...occurrence,
    requestId: storageRequestId(occurrence),
    expectedGeneration: placement.generation,
    target,
    inputDigest,
  };
  expect(NanoHostEpochInvalidationSchema.parse(intent)).toEqual(intent);
  expect(
    NanoHostEpochInvalidationSchema.safeParse({ ...intent, inputDigest: `sha256:${inputDigest}` })
      .success
  ).toBe(false);
});

it('rejects a prefixed epoch fence before committing a reservation and reopens the bare receipt', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-vault-epoch-form-'));
  let db = openCoreDb(root);
  try {
    applyMigrations(db);
    const placement = {
      deploymentId: readDataRootLayoutMarker(root).deploymentId,
      runtimeTargetId: 'original-target',
      physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000001',
      generation: '1',
    };
    const occurrence = vaultEpochFenceOccurrence(placement);
    const target = {
      runtimeTargetId: placement.runtimeTargetId,
      physicalEpoch: placement.physicalEpoch,
      holderReceiptIds: [],
    };
    const inputDigest = sha256CanonicalJson(target);
    const intent = {
      ...occurrence,
      requestId: storageRequestId(occurrence),
      expectedGeneration: placement.generation,
      target,
      inputDigest,
    };
    const prefixed = { ...intent, inputDigest: `sha256:${inputDigest}` };
    const insert = db.sqlite.transaction((candidate: NanoHostEpochInvalidation) =>
      insertNanoHostEpochFenceReservation(db, candidate)
    );
    expect(() => insert(prefixed)).toThrow('outside its original occurrence');
    expect(() => insert({ ...intent, inputDigest: '0'.repeat(64) })).toThrow(
      'outside its original occurrence'
    );
    expect(readNanoHostEpochFenceRecord(db, intent.requestId)).toEqual({ state: 'absent' });
    expect(
      db.sqlite
        .prepare('SELECT count(*) FROM idempotency_requests WHERE request_key=?')
        .pluck()
        .get(intent.requestId)
    ).toBe(0);

    const reserved = db.sqlite.transaction(() =>
      reserveVaultEpochFenceInDb(db, placement, true, () => true)
    )();
    expect(reserved).toEqual({ state: 'settled', receipt: intent });
    const settled = db.sqlite.transaction(() =>
      fenceNanoHostEpochInDb(db, intent, true, (original) => isDeepStrictEqual(original, intent))
    )();
    expect(settled).toMatchObject({ state: 'settled', receipt: { intent } });
    db.sqlite.close();
    db = openCoreDb(root);
    expect(inspectNanoHostEpochFenceReceipt(db, intent, false)).toEqual(settled);
    expect(inspectNanoHostEpochFenceReceipt(db, prefixed, true)).toEqual({ state: 'conflict' });
  } finally {
    db.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('reuses the applied physical fence on a newer transport generation without granting a writer', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-vault-repeat-epoch-'));
  const db = openCoreDb(root);
  try {
    applyMigrations(db);
    const placement = {
      deploymentId: readDataRootLayoutMarker(root).deploymentId,
      runtimeTargetId: 'original-target',
      physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000001',
      generation: '1',
    };
    const newer = { ...placement, generation: '2' };
    const referenceId = allocateEntityId('vault');
    db.sqlite.transaction(() =>
      applyControlVault(db, {
        kind: 'reference-create',
        record: {
          referenceId,
          ownerScope: 'server',
          displayName: 'Repeat epoch',
          secretKind: 'provider-api-key',
          backendKind: 'encrypted-file',
        },
      })
    )();
    const reserve = (original: typeof placement) =>
      db.sqlite.transaction(() =>
        reserveVaultEpochFenceInDb(db, original, true, (selected) =>
          isDeepStrictEqual(selected, original)
        )
      )();
    function expectWriterRefused(phase: string) {
      expect(
        () =>
          db.sqlite.transaction(() =>
            applyControlVault(db, {
              kind: 'reference-writer',
              record: {
                action: 'delegate',
                referenceId,
                receiptId: 'late-holder',
                expectedVersion: 1,
                expectedGeneration: 0,
                placement: newer,
              },
            })
          )(),
        `The same physical Epoch cannot authorize a writer ${phase}`
      ).toThrow('Credential family is busy.');
      expect(vaultCredentialWriterOf(requireVaultReference(db, referenceId))).toMatchObject({
        mode: 'core',
        generation: 0,
      });
    }
    const initial = reserve(placement);
    if (initial.state !== 'settled')
      throw new Error('The initial original retirement must reserve.');
    expectWriterRefused('as soon as its restriction is reserved');
    const first = db.sqlite.transaction(() =>
      fenceNanoHostEpochInDb(db, initial.receipt, true, (selected) =>
        isDeepStrictEqual(selected, initial.receipt)
      )
    )();
    expect(first.state).toBe('settled');
    expect(
      reserve(newer),
      'Restricting a newer transport generation must reuse the original physical fence'
    ).toEqual(initial);
    expect(inspectNanoHostEpochFenceReceipt(db, initial.receipt, true)).toEqual(first);
    expect(
      readNanoHostEpochFenceRecord(db, storageRequestId(vaultEpochFenceOccurrence(newer)))
    ).toEqual({ state: 'absent' });
    expectWriterRefused('after the original receipt is replayed');
  } finally {
    db.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('holds the exact no-Turn epoch census across immutable staging and opens only a disjoint writer', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-vault-epoch-'));
  let db = openCoreDb(root);
  try {
    applyMigrations(db);
    const placement = {
      deploymentId: readDataRootLayoutMarker(root).deploymentId,
      runtimeTargetId: 'original-target',
      physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000001',
      generation: 'original-connection-generation',
    };
    const createReference = () => {
      const referenceId = allocateEntityId('vault');
      db.sqlite.transaction(() =>
        applyControlVault(db, {
          kind: 'reference-create',
          record: {
            referenceId,
            ownerScope: 'server',
            displayName: 'Epoch fixture',
            secretKind: 'provider-api-key',
            backendKind: 'encrypted-file',
          },
        })
      )();
      return referenceId;
    };
    const reserve = (
      referenceId: string,
      receiptId: string,
      writerPlacement: typeof placement | null = placement
    ) =>
      db.sqlite.transaction(() =>
        applyControlVault(db, {
          kind: 'reference-writer',
          record: {
            action: 'delegate',
            referenceId,
            receiptId,
            expectedVersion: 1,
            expectedGeneration: 0,
            ...(writerPlacement && { placement: writerPlacement }),
          },
        })
      )();
    const abandon = (referenceId: string, receiptId: string) =>
      db.sqlite.transaction(() =>
        applyControlVault(db, {
          kind: 'reference-writer',
          record: {
            action: 'abandon',
            referenceId,
            receiptId,
            expectedVersion: 1,
            expectedGeneration: 1,
            neverSent: { receiptId },
          },
        })
      )();

    const first = createReference();
    const second = createReference();
    const abandoned = createReference();
    const unscoped = createReference();
    const successor = createReference();
    const late = createReference();
    reserve(first, 'first-pending-holder');

    const occurrence = vaultEpochFenceOccurrence(placement);
    const intentFor = (holderReceiptIds: string[]): NanoHostEpochInvalidation => {
      const target = {
        runtimeTargetId: placement.runtimeTargetId,
        physicalEpoch: placement.physicalEpoch,
        holderReceiptIds,
      };
      return {
        ...occurrence,
        target,
        requestId: storageRequestId(occurrence),
        expectedGeneration: placement.generation,
        inputDigest: sha256CanonicalJson(target),
      };
    };
    const stale = intentFor(['first-pending-holder']);
    reserve(second, 'second-pending-holder');
    reserve(abandoned, 'abandoned-holder');

    let staged: NanoHostEpochInvalidation | null = null;
    const fence = (intent: NanoHostEpochInvalidation) =>
      db.sqlite.transaction(() =>
        fenceNanoHostEpochInDb(db, intent, true, (original) => isDeepStrictEqual(original, staged))
      )();
    staged = stale;
    expect(fence(stale)).toEqual({ state: 'unknown' });
    staged = null;
    const census = (completeHistory: boolean, verified: boolean) =>
      db.sqlite.transaction(() =>
        reserveVaultEpochFenceInDb(db, placement, completeHistory, () => verified)
      )();
    expect(census(true, false)).toEqual({ state: 'unknown' });
    expect(census(false, true)).toEqual({ state: 'unknown' });
    reserve(unscoped, 'unscoped-holder', null);
    expect(census(true, true)).toEqual({ state: 'unknown' });
    abandon(unscoped, 'unscoped-holder');
    const complete = intentFor([
      'abandoned-holder',
      'first-pending-holder',
      'second-pending-holder',
    ]);
    expect(census(true, true)).toEqual({ state: 'settled', receipt: complete });
    expect(readCommandRequestRecordsFromSqlite(db.sqlite)).toEqual([]);
    expect(
      getCommandRequestRecordFromDb(db, complete.requestId, new Date().toISOString())
    ).toBeNull();
    expect(inspectNanoHostEpochFenceReceipt(db, complete, true)).toEqual({ state: 'absent' });
    expect(inspectNanoHostEpochFenceReceipt(db, stale, true)).toEqual({ state: 'conflict' });
    expect(fence(complete)).toEqual({ state: 'unknown' });
    expect(() => reserve(late, 'late-old-writer')).toThrow('Credential family is busy.');
    expect(() => reserve(late, 'unscoped-writer', null)).toThrow('Credential family is busy.');
    expect(() =>
      reserve(late, 'reconnected-writer', { ...placement, generation: 'new-generation' })
    ).toThrow('Credential family is busy.');
    expect(() =>
      reserve(successor, 'disjoint-writer', {
        ...placement,
        generation: 'new-generation',
        physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000002',
      })
    ).not.toThrow();
    abandon(abandoned, 'abandoned-holder');
    db.sqlite.close();
    db = openCoreDb(root);
    expect(census(false, true)).toEqual({ state: 'settled', receipt: complete });
    expect(fence(stale)).toEqual({ state: 'conflict' });
    staged = structuredClone(complete);
    const recorded = fence(complete);
    expect(recorded).toMatchObject({
      state: 'settled',
      receipt: { result: { fencedHolderReceiptIds: complete.target.holderReceiptIds } },
    });

    db.sqlite.close();
    db = openCoreDb(root);
    expect(inspectNanoHostEpochFenceReceipt(db, complete, false)).toEqual(recorded);
    expect(inspectNanoHostEpochFenceReceipt(db, stale, true)).toEqual({ state: 'conflict' });
    for (const [referenceId, holder] of [
      [first, 'first-pending-holder'],
      [second, 'second-pending-holder'],
    ] as const) {
      expect(vaultCredentialWriterOf(requireVaultReference(db, referenceId))).toMatchObject({
        state: 'fenced',
        holder,
        placement,
      });
      expect(getVaultInjectionReceipt(db, holder)).toBeNull();
    }
    expect(vaultCredentialWriterOf(requireVaultReference(db, abandoned))).toMatchObject({
      mode: 'core',
    });
    expect(() => reserve(late, 'late-old-writer')).toThrow('Credential family is busy.');
    expect(() =>
      reserve(late, 'reconnected-writer', { ...placement, generation: 'new-generation' })
    ).toThrow('Credential family is busy.');
    expect(vaultCredentialWriterOf(requireVaultReference(db, successor))).toMatchObject({
      state: 'pending',
      holder: 'disjoint-writer',
    });
    expect(
      db.sqlite.prepare('SELECT count(*) FROM scheduler_execution_attempts').pluck().get()
    ).toBe(0);
  } finally {
    db.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('rejects non-canonical delegate placements and holds epoch census on unresolved retained holders', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-vault-epoch-hold-'));
  const db = openCoreDb(root);
  try {
    applyMigrations(db);
    const deploymentId = readDataRootLayoutMarker(root).deploymentId;
    const liveEpoch = 'hepoch_00000000-0000-7000-8000-000000000001';
    const digest = 'a'.repeat(64);
    const placement = {
      deploymentId,
      runtimeTargetId: 'original-target',
      physicalEpoch: liveEpoch,
      generation: '1',
    };
    const referenceId = allocateEntityId('vault');
    db.sqlite.transaction(() =>
      applyControlVault(db, {
        kind: 'reference-create',
        record: {
          referenceId,
          ownerScope: 'server',
          displayName: 'Unresolved epoch fixture',
          secretKind: 'provider-api-key',
          backendKind: 'encrypted-file',
        },
      })
    )();

    for (const invalid of ['pre-witness', digest] as const) {
      expect(() =>
        db.sqlite.transaction(() =>
          applyControlVault(db, {
            kind: 'reference-writer',
            record: {
              action: 'delegate',
              referenceId,
              receiptId: `bad-${invalid.slice(0, 8)}`,
              expectedVersion: 1,
              expectedGeneration: 0,
              placement: { ...placement, physicalEpoch: invalid },
            },
          })
        )()
      ).toThrow();
      expect(
        db.sqlite.transaction(() =>
          reserveVaultEpochFenceInDb(db, { ...placement, physicalEpoch: invalid }, true, () => true)
        )()
      ).toEqual({ state: 'conflict' });
    }

    const seedRetainedWriter = (physicalEpoch: string, state: 'pending' | 'active') => {
      // RAW-SQL(corruption): unresolved retained writer epoch; the Vault delegate writer refuses it.
      db.sqlite
        .prepare('UPDATE vault_references SET credential_writer_json=? WHERE reference_id=?')
        .run(
          JSON.stringify(
            writeRetainedV1({
              generation: 1,
              mode: 'gateway',
              holder: 'retained-holder',
              placement: { ...placement, physicalEpoch },
              state,
            })
          ),
          referenceId
        );
    };

    for (const invalid of [digest, 'pre-witness'] as const) {
      for (const state of ['active', 'pending'] as const) {
        seedRetainedWriter(invalid, state);
        expect(
          db.sqlite.transaction(() =>
            reserveVaultEpochFenceInDb(db, placement, true, () => true)
          )(),
          `${invalid}:${state}`
        ).toEqual({ state: 'unknown' });
      }
    }

    db.sqlite.transaction(() =>
      applyControlVault(db, { kind: 'reference-revoke', record: { referenceId } })
    )();
    expect(
      db.sqlite.transaction(() => reserveVaultEpochFenceInDb(db, placement, true, () => true))()
    ).toMatchObject({ state: 'settled', receipt: { target: { holderReceiptIds: [] } } });
  } finally {
    db.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});
