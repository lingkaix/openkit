import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonicalNativeEnvironment,
  NativeEnvironmentRecordSchema,
} from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import { type CoreDb, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { nanoHostStoreDescriptor } from '../storage/nanohost-store-descriptor.js';
import {
  readAdmittedImageEnvironmentEvidence,
  readWorkerImageEnvironmentJsonEvidence,
} from '../storage/test-support/worker-image-environment.fixture.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { disposeTestStore } from '../test-support/store.js';
import { requireTestNanoHostOwner } from '../test-support/tail-port-a.js';
import { admitSupplyResident } from '../test-support/worker-supply-resident.js';
import type { NanoHostSessionEffectRequest } from './nanohost-session-dispatch.js';
import {
  WorkerImageSettlementConflict,
  WorkerImageSettlementIdentitySchema,
  WorkerImageSettlementSchema,
} from './worker-image-settlements.js';
import {
  admitWorkerImageEnvironment as admitNativeWorkerImageEnvironment,
  insertWorkerImageSettlementInTransaction,
  readAdmittedWorkerImageEnvironment,
  readWorkerImageSettlement,
  type WorkerImageSettlement,
  type WorkerImageSettlementIdentity,
} from './worker-image-settlements-records.js';

const imageDigest = `sha256:${'d'.repeat(64)}`;
const defaultsDigest = 'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';
const candidate = {
  authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
  authoredArtifactVersion: 1 as const,
  authoredContentDigest: `sha256:${'a'.repeat(64)}`,
  inputDigest: `sha256:${'b'.repeat(64)}`,
};

/**
 * The Core-frame image writers have no production caller after K8. The App confirms defaults through the
 * acknowledged NanoHost owner (`owner.workerImage`), used by `admitWorkerImageEnvironment` below. It
 * settles an image receipt only after its dispatch wrote the Core image-intent journal and a peer answered,
 * so a receipt is seeded through the same record insert the settle step uses.
 */
const writeWorkerImageSettlement = async (db: CoreDb, input: WorkerImageSettlement) => {
  await mutateAdmittedTestNanoHost(db, (sqlite) =>
    insertWorkerImageSettlementInTransaction({ sqlite }, WorkerImageSettlementSchema.parse(input))
  );
};
const admitWorkerImageEnvironment = (
  db: CoreDb,
  candidate: WorkerImageSettlementIdentity,
  input: unknown
) =>
  requireTestNanoHostOwner(db).workerImage({
    kind: 'environment',
    candidate: WorkerImageSettlementIdentitySchema.parse(candidate),
    environment: NativeEnvironmentRecordSchema.parse(input),
  });

/** The Core-frame reader is retired; admitted image defaults are read from the NanoHost file. */
const readAdmitted = (db: CoreDb, digest: string) =>
  readAdmittedImageEnvironmentEvidence(db, digest);

describe('confirmed image environment settlement', () => {
  it('withholds defaults until exact confirmation and carries admission across restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-native-env-'));
    let db = openCoreDb(root);
    try {
      applyMigrations(db);
      await openAdmittedTestNanoHost(db);
      expect(readAdmitted(db, imageDigest)).toBeNull();
      await expect(
        async () =>
          await admitWorkerImageEnvironment(db, candidate, {
            imageDigest,
            defaultsDigest,
            values: {},
          })
      ).rejects.toThrow(WorkerImageSettlementConflict);
      await writeWorkerImageSettlement(db, {
        ...candidate,
        requestId: '1'.repeat(64),
        operation: 'image.acquire',
        outcome: { kind: 'success', imageDigest },
      });
      expect(readAdmitted(db, imageDigest)).toBeNull();
      await expect(
        async () =>
          await admitWorkerImageEnvironment(
            db,
            { ...candidate, authoredContentDigest: `sha256:${'c'.repeat(64)}` },
            { imageDigest, defaultsDigest, values: {} }
          )
      ).rejects.toThrow(WorkerImageSettlementConflict);
      await expect(
        async () =>
          await admitWorkerImageEnvironment(db, candidate, {
            imageDigest,
            defaultsDigest,
            values: { CHANGED: 'x' },
          })
      ).rejects.toThrow();
      expect(readAdmitted(db, imageDigest)).toBeNull();
      await admitWorkerImageEnvironment(db, candidate, { imageDigest, defaultsDigest, values: {} });
      db.sqlite.close();
      db = openCoreDb(root);
      await reopenAdmittedTestNanoHost(db);
      expect(readAdmitted(db, imageDigest)).toEqual({
        imageDigest,
        defaultsDigest,
        values: {},
      });
      await expect(
        async () =>
          await admitWorkerImageEnvironment(db, candidate, {
            imageDigest,
            defaultsDigest,
            values: { CHANGED: 'x' },
          })
      ).rejects.toThrow();
      const extended = JSON.stringify(
        { imageDigest, defaultsDigest, values: {}, note: 'inert future metadata' },
        null,
        2
      );
      await mutateAdmittedTestNanoHost(db, (sqlite) =>
        sqlite
          .prepare(
            'UPDATE worker_image_settlements SET native_environment_json = ? WHERE request_id = ?'
          )
          .run(extended, '1'.repeat(64))
      );
      await admitWorkerImageEnvironment(db, candidate, { imageDigest, defaultsDigest, values: {} });
      expect(readWorkerImageEnvironmentJsonEvidence(db, '1'.repeat(64))).toBe(extended);
    } finally {
      await disposeTestStore(root, db);
    }
  });
  it('refuses conflicting second admission before writing and revalidates durable bytes on read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-native-env-conflict-'));
    const db = openCoreDb(root);
    try {
      applyMigrations(db);
      await openAdmittedTestNanoHost(db);
      const second = {
        ...candidate,
        authoredArtifactId: 'ar_00000000-0000-7715-a7ab-a9e022886a62',
      };
      await writeWorkerImageSettlement(db, {
        ...candidate,
        requestId: '1'.repeat(64),
        operation: 'image.acquire',
        outcome: { kind: 'success', imageDigest },
      });
      await admitWorkerImageEnvironment(db, candidate, { imageDigest, defaultsDigest, values: {} });
      await writeWorkerImageSettlement(db, {
        ...second,
        requestId: '2'.repeat(64),
        operation: 'image.acquire',
        outcome: { kind: 'success', imageDigest },
      });
      const values = { CHANGED: 'literal' };
      const changedDigest = `sha256:${createHash('sha256').update(canonicalNativeEnvironment(values)).digest('hex')}`;
      await expect(
        async () =>
          await admitWorkerImageEnvironment(db, second, {
            imageDigest,
            defaultsDigest: changedDigest,
            values,
          })
      ).rejects.toThrow();
      expect(readWorkerImageEnvironmentJsonEvidence(db, '2'.repeat(64))).toBeNull();
      await mutateAdmittedTestNanoHost(db, (sqlite) =>
        sqlite
          .prepare(
            'UPDATE worker_image_settlements SET native_environment_json = ? WHERE request_id = ?'
          )
          .run(
            JSON.stringify({ imageDigest: `sha256:${'e'.repeat(64)}`, defaultsDigest, values: {} }),
            '1'.repeat(64)
          )
      );
      expect(() => readAdmitted(db, imageDigest)).toThrow();
      await mutateAdmittedTestNanoHost(db, (sqlite) =>
        sqlite
          .prepare(
            'UPDATE worker_image_settlements SET native_environment_json = ? WHERE request_id = ?'
          )
          .run(
            JSON.stringify({ imageDigest, defaultsDigest, values: { CHANGED: 'x' } }),
            '1'.repeat(64)
          )
      );
      expect(() => readAdmitted(db, imageDigest)).toThrow();
    } finally {
      await disposeTestStore(root, db);
    }
  });
});

const acquisition = {
  ...candidate,
  requestId: '1'.repeat(64),
  operation: 'image.acquire',
  outcome: { kind: 'success', imageDigest },
} satisfies WorkerImageSettlement;
const failedBuild = {
  ...candidate,
  requestId: '2'.repeat(64),
  operation: 'image.build',
  outcome: { kind: 'failure', failureCode: 'effect_failed' },
} satisfies WorkerImageSettlement;

/** Builds a confirmed environment with a valid digest for these fixture values. */
function defaults(values: Record<string, string>) {
  const digest = createHash('sha256').update(canonicalNativeEnvironment(values), 'utf8');
  return { imageDigest, defaultsDigest: `sha256:${digest.digest('hex')}`, values };
}

it('reopens exact NanoHost image records and refuses changed replays and defaults', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-nanohost-image-settlement-'));
  const path = join(root, 'server/extensions', nanoHostStoreDescriptor.owner, 'state.sqlite');
  mkdirSync(dirname(path), { recursive: true });
  let sqlite = new Database(path);
  onTestFinished(() => {
    if (sqlite.open) sqlite.close();
    rmSync(root, { force: true, recursive: true });
  });
  const migrationsFolder = fileURLToPath(
    new URL('../../drizzle/extensions/nanohost/', import.meta.url)
  );
  migrate(drizzle(sqlite), { migrationsFolder });

  const insert = (value: WorkerImageSettlement) =>
    sqlite
      .transaction(() => insertWorkerImageSettlementInTransaction({ sqlite }, value))
      .immediate();
  const admit = (record: ReturnType<typeof defaults>) =>
    admitNativeWorkerImageEnvironment({ sqlite }, candidate, record);

  const unordered = defaults({ Z_LAST: 'z', A_FIRST: 'a' });
  const canonical = defaults({ A_FIRST: 'a', Z_LAST: 'z' });
  expect(readWorkerImageSettlement({ sqlite }, acquisition.requestId)).toBeNull();
  expect(() => admit(unordered)).toThrow(WorkerImageSettlementConflict);
  expect(insert(failedBuild)).toStrictEqual(failedBuild);
  expect(() => admit(unordered)).toThrow(WorkerImageSettlementConflict);
  expect(insert(acquisition)).toStrictEqual(acquisition);
  expect(readAdmittedWorkerImageEnvironment({ sqlite }, imageDigest)).toBeNull();
  admit(unordered);

  sqlite.close();
  sqlite = new Database(path, { fileMustExist: true });
  expect(
    sqlite
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations' ORDER BY name"
      )
      .pluck()
      .all()
  ).toEqual(
    [
      ...nanoHostStoreDescriptor.requiredTables,
      'lifecycle_original_commits',
      'receipt_prune_horizon',
    ].sort()
  );
  expect(readWorkerImageSettlement({ sqlite }, acquisition.requestId)).toEqual(acquisition);
  expect(readWorkerImageSettlement({ sqlite }, failedBuild.requestId)).toEqual(failedBuild);
  expect(readAdmittedWorkerImageEnvironment({ sqlite }, imageDigest)).toEqual(canonical);
  expect(
    sqlite
      .prepare('SELECT native_environment_json FROM worker_image_settlements WHERE request_id = ?')
      .pluck()
      .get(acquisition.requestId)
  ).toBe(JSON.stringify(canonical));

  expect(insert(acquisition)).toBeNull();
  expect(insert(failedBuild)).toBeNull();
  admit(canonical);
  const changes = sqlite.prepare('SELECT total_changes()').pluck();
  expect(changes.get()).toBe(0);

  const changesToOriginal: Partial<WorkerImageSettlement>[] = [
    { operation: failedBuild.operation },
    { authoredArtifactId: 'ar_00000000-0000-7715-a7ab-a9e022886a62' },
    { authoredContentDigest: `sha256:${'e'.repeat(64)}` },
    { inputDigest: `sha256:${'f'.repeat(64)}` },
    { outcome: { ...acquisition.outcome, imageDigest: `sha256:${'0'.repeat(64)}` } },
    { outcome: failedBuild.outcome },
  ];
  for (const change of changesToOriginal) {
    expect(() => insert({ ...acquisition, ...change })).toThrow(WorkerImageSettlementConflict);
  }
  expect(() => admit(defaults({ A_FIRST: 'changed' }))).toThrow(WorkerImageSettlementConflict);
  expect(changes.get()).toBe(0);
  expect(readWorkerImageSettlement({ sqlite }, acquisition.requestId)).toEqual(acquisition);
  expect(readAdmittedWorkerImageEnvironment({ sqlite }, imageDigest)).toEqual(canonical);
});

describe('confirmed measured image reuse and inspection refusal', () => {
  it.each(['unavailable', 'stale'] as const)(
    'refuses %s confirmed default inspection before Sandbox creation without repeating the authored build',
    async (inspection) => {
      const effects: NanoHostSessionEffectRequest[] = [];
      await expect(
        admitSupplyResident(`native_${inspection}`, { nativeValues: {}, inspection, effects })
      ).rejects.toThrow('different digest');
      expect(effects.filter((effect) => effect.kind === 'image.acquire')).toHaveLength(1);
      expect(effects.map((effect) => effect.kind)).not.toContain('image.build');
      expect(effects.map((effect) => effect.kind)).not.toContain('sandbox.create');
    }
  );

  it('materializes the confirmed measured image instead of repeating its authored build', async () => {
    const effects: NanoHostSessionEffectRequest[] = [];
    const admitted = await admitSupplyResident('native_confirmed_build', {
      nativeValues: {},
      effects,
    });
    try {
      expect(effects.filter((effect) => effect.kind === 'image.acquire')).toEqual([
        expect.objectContaining({
          input: expect.objectContaining({
            imageReference: `sha256:${'a'.repeat(64)}`,
          }),
        }),
      ]);
      expect(effects.map((effect) => effect.kind)).not.toContain('image.build');
    } finally {
      await admitted.cleanup();
    }
  });
});
