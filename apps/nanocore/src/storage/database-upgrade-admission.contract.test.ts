import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import {
  insertOpenKitAccessTokenRecordInTx,
  readAccessTokenSnapshotForRestoreInTx,
  revokeOpenKitAccessTokenRecordInTx,
  verifyAndRecordOpenKitAccessTokenUseInTx,
} from '../auth/identity-tx.js';
import { isScopeAdmitted, scopeAuthorityFailure } from '../bootstrap/readiness.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { sealDataRootBackup, verifyDataRootBackup } from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { restoreDataRootBackup } from '../workspace/data-root-restore.js';
import { prepareDatabases } from './boot-preparation.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { admitDataRootForBoot, verifyCoreRestoreCopy, verifyServerOwnerRestoreCopy } from './db.js';
import { coreDbPath, serverStoragePath } from './fs-layout.js';
import {
  assertCurrentCoreSchema,
  assertCurrentServerOwnerSchema,
  listAppliedNativeMigrationIds,
  readCoreJournal,
  readServerOwnerJournal,
} from './migrate.js';
import { rewindSqliteDatabaseToMigration } from './test-support/drizzle-rewind.js';
import { withReadOnlySqliteCopy } from './test-support/read-sqlite-copy.js';
import { coreTarget, nanohostTarget } from './workspace-target.js';

const SHIPPED_DRIZZLE_DIR = fileURLToPath(new URL('../../drizzle', import.meta.url));
const ORIGINAL_CWD = process.cwd();

const roots: string[] = [];

afterEach(async () => {
  process.chdir(ORIGINAL_CWD);
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

interface DrizzleJournalFile {
  version: string;
  dialect: string;
  entries: Array<{
    idx: number;
    version: string;
    when: number;
    tag: string;
    breakpoints: boolean;
  }>;
}

function discoverServerJournalScopes(drizzleRoot: string): string[] {
  const scopes: string[] = ['core'];
  for (const group of ['services', 'extensions']) {
    const groupDir = join(drizzleRoot, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const scope = `${group}/${entry.name}`;
      if (existsSync(join(drizzleRoot, scope, 'meta', '_journal.json'))) scopes.push(scope);
    }
  }
  return scopes.sort();
}

/** Creates a temp working directory whose `drizzle/` holds shipped journals plus additive test steps. */
function makeUpgradedWorkdir(
  steps: readonly { readonly tagSuffix: string; readonly sql: string }[]
): string {
  const workdir = tempDir('openkit-upgrade-cwd-');
  const drizzleCopy = join(workdir, 'drizzle');
  cpSync(SHIPPED_DRIZZLE_DIR, drizzleCopy, { recursive: true });
  for (const scope of discoverServerJournalScopes(drizzleCopy)) {
    const scopeDir = join(drizzleCopy, scope);
    const journalPath = join(scopeDir, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as DrizzleJournalFile;
    let nextIdx = journal.entries.length;
    let nextWhen = (journal.entries.at(-1)?.when ?? 1_798_000_000_000) + 60_000;
    for (const step of steps) {
      const prefix = String(nextIdx).padStart(4, '0');
      const tag = `${prefix}_${step.tagSuffix}`;
      journal.entries.push({
        idx: nextIdx,
        version: '6',
        when: nextWhen,
        tag,
        breakpoints: true,
      });
      writeFileSync(join(scopeDir, `${tag}.sql`), step.sql, 'utf8');
      nextIdx += 1;
      nextWhen += 60_000;
    }
    writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`, 'utf8');
  }
  return workdir;
}

async function withCwd<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await run();
  } finally {
    process.chdir(previous);
  }
}

/** Seeds a valid deployment and sealed backup using the real shipped journals (version N). */
async function seedVersionNDeployment(
  beforeCapture?: (core: Database.Database, userId: string) => void,
  captureOptions?: {
    readonly afterCloseBeforeCapture?: (corePath: string) => void;
    readonly sealCwd?: string;
  }
): Promise<{
  readonly dataRoot: string;
  readonly backupRoot: string;
  readonly userId: string;
  readonly targetId: string;
}> {
  const container = tempDir('openkit-upgrade-root-');
  const dataRoot = join(container, 'data');
  const backupRoot = join(container, 'backup');
  await prepareDatabases(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });

  const userId = allocateEntityId('usr');
  const targetId = `nhid_${randomUUID()}`;
  const core = new Database(coreDbPath(dataRoot));
  try {
    core
      .prepare('INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)')
      .run(userId, 'Upgrade Operator', `${userId}@example.invalid`);
    beforeCapture?.(core, userId);
    core.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    core.close();
  }
  captureOptions?.afterCloseBeforeCapture?.(coreDbPath(dataRoot));
  const nh = new Database(serverStoragePath(dataRoot, 'nanohost'));
  try {
    nh.prepare(
      `INSERT INTO nanohost_integration_identities
         (identity_id, deployment_id, status, created_at)
       VALUES (?, 'dep_upgrade_test', 'active', '2026-12-25T00:00:00.000Z')`
    ).run(targetId);
    nh.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    nh.close();
  }

  const captureAndSeal = async () => {
    const captured = await captureDataRoot({
      dataRoot,
      backupRoot,
      earlier: null,
      isHeld: true,
    });
    await sealDataRootBackup({
      backupId: 'drb_00000000-0000-72d0-89a7-67474a8170db',
      backupRoot,
      captured,
      startedAt: '2026-12-25T00:00:00.000Z',
    });
  };
  if (captureOptions?.sealCwd) {
    await withCwd(captureOptions.sealCwd, captureAndSeal);
  } else {
    await captureAndSeal();
  }

  return { dataRoot, backupRoot, userId, targetId };
}

// Seed through the real Token owner, rewind cleanly to Core 0018, then seal with the Core 0018 journal.
async function sealedTokenBackup(subject: 'absent' | 'encoded null') {
  const prior = makeUpgradedWorkdir([]);
  const path = join(prior, 'drizzle', 'core', 'meta', '_journal.json');
  const journal: DrizzleJournalFile = JSON.parse(readFileSync(path, 'utf8'));
  journal.entries = journal.entries.filter(({ idx }) => idx <= 18);
  expect(journal.entries.at(-1)?.tag).toBe('0018_vault_session_fields');
  writeFileSync(path, JSON.stringify(journal));

  const token = () => ({
    tokenId: allocateEntityId('tok'),
    tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
  });
  const kept = token();
  const ended = token();
  const deployment = await seedVersionNDeployment(
    (core, ownerUserId) => {
      controlStoreFor(core).write((tx) => {
        for (const identity of [kept, ended]) {
          insertOpenKitAccessTokenRecordInTx(tx, {
            ...identity,
            ownerUserId,
            issuerRef: { kind: 'user', id: ownerUserId },
            principalRef: { kind: 'integration', id: identity.tokenId },
            scope: 'user',
            workspaceIds: [],
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          });
        }
      });
      for (const identity of [kept, ended]) {
        expect(
          controlStoreFor(core).write((tx) =>
            verifyAndRecordOpenKitAccessTokenUseInTx(tx, { expectedHash: identity.tokenHash })
          )?.tokenId === identity.tokenId
        ).toBe(true);
      }
      const issued = controlStoreFor(core).read(
        (tx) => readAccessTokenSnapshotForRestoreInTx(tx, new Date(), 'staged').usableTokenIds
      );
      expect(issued.has(kept.tokenId)).toBe(true);
      expect(issued.has(ended.tokenId)).toBe(true);
    },
    {
      sealCwd: prior,
      afterCloseBeforeCapture: (corePath) => {
        rewindSqliteDatabaseToMigration(corePath, {
          scope: 'core',
          throughTag: '0018_vault_session_fields',
        });
        if (subject === 'encoded null') {
          const historical = new Database(corePath, { fileMustExist: true });
          try {
            historical
              .prepare(
                "UPDATE openkit_access_tokens SET run_subject_json = 'null' WHERE token_id = ?"
              )
              .run(kept.tokenId); // write-time-exception: the issuer cannot store a historical encoded null.
            historical.pragma('wal_checkpoint(TRUNCATE)');
          } finally {
            historical.close();
          }
        }
      },
    }
  );
  const backupCore = coreDbPath(deployment.backupRoot);
  withReadOnlySqliteCopy(backupCore, (db) => {
    expect(listAppliedNativeMigrationIds(db, 'core').at(-1)).toBe('core_0018_vault_session_fields');
    expect(
      db
        .prepare('SELECT token_id FROM openkit_access_tokens WHERE run_subject_json IS NOT NULL')
        .pluck()
        .all()
    ).toEqual(subject === 'absent' ? [] : [kept.tokenId]);
  });
  return { ...deployment, kept, ended, backupCore };
}

function readTables(dbPath: string): string[] {
  const db = new Database(dbPath, { fileMustExist: true, readonly: true });
  try {
    return db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
      .pluck()
      .all() as string[];
  } finally {
    db.close();
  }
}

const STEP1 = {
  tagSuffix: 'upgrade_proof_s1',
  sql: 'CREATE TABLE `_upgrade_proof_s1` (`id` text PRIMARY KEY NOT NULL);\n',
} as const;
const STEP2 = {
  tagSuffix: 'upgrade_proof_s2',
  sql: 'CREATE TABLE `_upgrade_proof_s2` (`id` text PRIMARY KEY NOT NULL);\n',
} as const;

describe('database upgrade admission at start, restore, and serving boundaries (upgrade-across-core-migration-1225)', () => {
  it('admits an earlier prefix of Core and NanoHost at boot and restore, brings both up to date, and keeps stored rows', async () => {
    const { dataRoot, backupRoot, userId, targetId } = await seedVersionNDeployment();
    const v1Workdir = makeUpgradedWorkdir([STEP1]);
    const restoredRoot = join(tempDir('openkit-upgrade-restore-'), 'restored');

    await withCwd(v1Workdir, async () => {
      // Backup made one migration earlier verifies and restores under version N+1.
      await expect(verifyDataRootBackup(backupRoot)).resolves.toBeDefined();
      await expect(
        restoreDataRootBackup({ backupRoot, dataRoot: restoredRoot, replaces: 'none' })
      ).resolves.toBeDefined();

      // Starting on both the original deployment and the restored backup brings Core and NanoHost up to date.
      for (const root of [dataRoot, restoredRoot]) {
        expect(await admitDataRootForBoot(root)).toBe(false);
        await prepareDatabases(root, {
          freshInitialization: false,
          releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        });

        expect(readTables(coreDbPath(root))).toContain('_upgrade_proof_s1');
        expect(readTables(serverStoragePath(root, 'nanohost'))).toContain('_upgrade_proof_s1');

        const core = new Database(coreDbPath(root), { fileMustExist: true, readonly: true });
        try {
          expect(readCoreJournal(core, () => new Database(':memory:')).current).toBe(true);
          expect(core.prepare('SELECT id FROM users WHERE id = ?').get(userId)).toEqual({
            id: userId,
          });
        } finally {
          core.close();
        }
        const nh = new Database(serverStoragePath(root, 'nanohost'), {
          fileMustExist: true,
          readonly: true,
        });
        try {
          expect(
            readServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:')).current
          ).toBe(true);
          expect(
            nh
              .prepare(
                'SELECT identity_id FROM nanohost_integration_identities WHERE identity_id = ?'
              )
              .get(targetId)
          ).toEqual({ identity_id: targetId });
        } finally {
          nh.close();
        }
      }
    });
  });

  // A-FLT-98. Compare the capture and the replaced deployment before preserving access.
  it('restores a sealed Core 0018 backup with SQL NULL subjects and honors a later revocation', async () => {
    const { dataRoot, backupRoot, backupCore, kept, ended } = await sealedTokenBackup('absent');
    const original = readFileSync(backupCore);
    await prepareDatabases(dataRoot, {
      freshInitialization: false,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const replaced = new Database(coreDbPath(dataRoot), { fileMustExist: true });
    try {
      expect(
        controlStoreFor(replaced).write((tx) =>
          revokeOpenKitAccessTokenRecordInTx(tx, ended.tokenId)
        )
      ).toMatchObject({ status: 'revoked' });
      const current = controlStoreFor(replaced).read(
        (tx) => readAccessTokenSnapshotForRestoreInTx(tx, new Date(), 'replaced').usableTokenIds
      );
      expect(current.has(kept.tokenId)).toBe(true);
      expect(current.has(ended.tokenId)).toBe(false);
    } finally {
      replaced.close();
    }

    const restored = join(tempDir('openkit-token-restore-'), 'restored');
    const { reconciliation } = await restoreDataRootBackup({
      backupRoot,
      dataRoot: restored,
      replaces: dataRoot,
    });
    expect(reconciliation).toMatchObject({
      replacesMode: 'named',
      counts: { endedAccessTokens: 1, disabledUsers: 0 },
    });
    expect(readFileSync(backupCore).equals(original)).toBe(true);
    const core = new Database(coreDbPath(restored), { fileMustExist: true });
    try {
      expect(readCoreJournal(core, () => new Database(':memory:')).current).toBe(true);
      const use = (expectedHash: string) =>
        controlStoreFor(core).write((tx) =>
          verifyAndRecordOpenKitAccessTokenUseInTx(tx, { expectedHash })
        );
      expect(use(kept.tokenHash)).toMatchObject({ tokenId: kept.tokenId });
      expect(use(ended.tokenHash)).toBeNull();
      expect(listAppliedNativeMigrationIds(core, 'core')).toContain(
        'core_0019_drop_unused_token_run_subject'
      );
      expect(
        core.prepare("SELECT name FROM pragma_table_info('openkit_access_tokens')").pluck().all()
      ).not.toContain('run_subject_json');
    } finally {
      core.close();
    }
  });

  // A-STO-35. A refused staged upgrade cannot publish a less restricted token.
  it('refuses a sealed Core 0018 backup with a stored subject before publishing the target', async () => {
    const { backupRoot, backupCore } = await sealedTokenBackup('encoded null');
    const original = readFileSync(backupCore);
    const restored = join(tempDir('openkit-token-refusal-'), 'restored');
    await expect(
      restoreDataRootBackup({ backupRoot, dataRoot: restored, replaces: 'none' }).then(
        () => 'published'
      )
    ).rejects.toThrow(/migration=core_0019_drop_unused_token_run_subject;/);
    expect(existsSync(restored)).toBe(false);
    expect(readFileSync(backupCore).equals(original)).toBe(true);
  });

  it('refuses unknown, changed, gapped, schema-mismatched, and later-version Core databases before writing anything, with truthful messages', async () => {
    const v2Workdir = makeUpgradedWorkdir([STEP1, STEP2]);
    const v1Workdir = makeUpgradedWorkdir([STEP1]);

    const cases: ReadonlyArray<{
      readonly label: string;
      readonly checkWorkdir: string;
      readonly prepare: (dataRoot: string) => Promise<void>;
      readonly expectedMessage: RegExp;
    }> = [
      {
        label: 'unknown migration',
        checkWorkdir: v2Workdir,
        prepare: async (dataRoot) => {
          const core = new Database(coreDbPath(dataRoot));
          try {
            const latest = core
              .prepare('SELECT MAX(created_at) AS maxWhen FROM __drizzle_migrations')
              .get() as { maxWhen: number };
            core
              .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
              .run('f'.repeat(64), latest.maxWhen + 12_345);
            core.pragma('wal_checkpoint(TRUNCATE)');
          } finally {
            core.close();
          }
        },
        expectedMessage: /unknown migration/i,
      },
      {
        label: 'changed migration',
        checkWorkdir: v2Workdir,
        prepare: async (dataRoot) => {
          await withCwd(v1Workdir, async () => {
            await prepareDatabases(dataRoot, {
              freshInitialization: false,
              releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
            });
          });
          const core = new Database(coreDbPath(dataRoot));
          try {
            const last = core
              .prepare(
                'SELECT created_at AS createdAt FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1'
              )
              .get() as { createdAt: number };
            const changed = core
              .prepare('UPDATE __drizzle_migrations SET hash = ? WHERE created_at = ?')
              .run('0'.repeat(64), last.createdAt);
            expect(changed.changes).toBe(1);
            core.pragma('wal_checkpoint(TRUNCATE)');
          } finally {
            core.close();
          }
        },
        expectedMessage: /modified migration|digest does not match/i,
      },
      {
        label: 'gap in migration order',
        checkWorkdir: v2Workdir,
        prepare: async (dataRoot) => {
          await withCwd(v2Workdir, async () => {
            await prepareDatabases(dataRoot, {
              freshInitialization: false,
              releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
            });
          });
          const core = new Database(coreDbPath(dataRoot));
          try {
            const rows = core
              .prepare(
                'SELECT created_at AS createdAt FROM __drizzle_migrations ORDER BY created_at ASC'
              )
              .all() as { createdAt: number }[];
            // Remove the second-to-last row (STEP1) while keeping STEP2 -> strict gap in order.
            const step1Row = rows.at(-2)!;
            const removed = core
              .prepare('DELETE FROM __drizzle_migrations WHERE created_at = ?')
              .run(step1Row.createdAt);
            expect(removed.changes).toBe(1);
            core.pragma('wal_checkpoint(TRUNCATE)');
          } finally {
            core.close();
          }
        },
        expectedMessage: /gap in the shipped migration order/i,
      },
      {
        label: 'schema mismatch against ledger',
        checkWorkdir: v1Workdir,
        prepare: async (dataRoot) => {
          const core = new Database(coreDbPath(dataRoot));
          try {
            core.exec('CREATE TABLE `_stray_unrecorded_table` (`id` text PRIMARY KEY NOT NULL);');
            core.pragma('wal_checkpoint(TRUNCATE)');
          } finally {
            core.close();
          }
        },
        expectedMessage: /schema does not match/i,
      },
      {
        label: 'database of a later version',
        checkWorkdir: ORIGINAL_CWD,
        prepare: async (dataRoot) => {
          await withCwd(v1Workdir, async () => {
            await prepareDatabases(dataRoot, {
              freshInitialization: false,
              releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
            });
          });
        },
        expectedMessage: /newer version|beyond this release/i,
      },
    ];

    for (const testCase of cases) {
      const { dataRoot } = await seedVersionNDeployment();
      await testCase.prepare(dataRoot);
      const before = readFileSync(coreDbPath(dataRoot));

      await withCwd(testCase.checkWorkdir, async () => {
        const bootErr = await admitDataRootForBoot(dataRoot).catch((error: unknown) => error);
        expect(bootErr, testCase.label).toBeInstanceOf(Error);
        const msg = (bootErr as Error).message;
        expect(msg, testCase.label).toMatch(testCase.expectedMessage);
        expect(msg, testCase.label).not.toContain('A fresh v0.2.0 installation is required.');
        expect(msg, testCase.label).not.toContain('Storage Reinstall');

        const prepErr = await prepareDatabases(dataRoot, {
          freshInitialization: false,
          releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        }).catch((error: unknown) => error);
        expect(prepErr, testCase.label).toBeInstanceOf(Error);
        expect((prepErr as Error).message, testCase.label).toMatch(testCase.expectedMessage);

        let restoreErr: unknown;
        try {
          verifyCoreRestoreCopy(coreDbPath(dataRoot));
        } catch (error) {
          restoreErr = error;
        }
        expect(restoreErr, testCase.label).toBeInstanceOf(Error);
        expect((restoreErr as Error).message, testCase.label).toMatch(testCase.expectedMessage);
      });

      expect(readFileSync(coreDbPath(dataRoot)).equals(before), testCase.label).toBe(true);
    }
  });

  it('answers a foreign-baseline or ledger-less Core database at boot, migration, and restore with the owner text, without writing a byte', async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly prepare: (dataRoot: string) => void;
      readonly expectedPhrases: readonly string[];
    }> = [
      {
        label: 'foreign baseline (data of an earlier release)',
        prepare: (dataRoot) => {
          const core = new Database(coreDbPath(dataRoot));
          try {
            const first = core
              .prepare(
                'SELECT created_at AS createdAt FROM __drizzle_migrations ORDER BY created_at ASC LIMIT 1'
              )
              .get() as { createdAt: number };
            const changed = core
              .prepare('UPDATE __drizzle_migrations SET hash = ? WHERE created_at = ?')
              .run('e'.repeat(64), first.createdAt);
            expect(changed.changes).toBe(1);
            core.pragma('wal_checkpoint(TRUNCATE)');
          } finally {
            core.close();
          }
        },
        expectedPhrases: [
          'cannot open the Core database',
          'was not changed',
          '0.1.x',
          'rc.7',
          'empty Data Root',
          'may be damaged',
          'Backup And Restore',
        ],
      },
      {
        label: 'missing migration ledger',
        prepare: (dataRoot) => {
          const core = new Database(coreDbPath(dataRoot));
          try {
            core.exec('DROP TABLE __drizzle_migrations;');
            core.pragma('wal_checkpoint(TRUNCATE)');
          } finally {
            core.close();
          }
        },
        expectedPhrases: [
          'cannot open the Core database',
          'no migration ledger',
          'was not changed',
          '0.1.x',
          'rc.7',
          'empty Data Root',
          'may be damaged',
          'Backup And Restore',
        ],
      },
    ];

    for (const testCase of cases) {
      const { dataRoot } = await seedVersionNDeployment();
      testCase.prepare(dataRoot);
      const before = readFileSync(coreDbPath(dataRoot));

      const assertPhrases = (message: string) => {
        for (const phrase of testCase.expectedPhrases)
          expect(message, `${testCase.label}: ${phrase}`).toContain(phrase);
        expect(message, testCase.label).not.toContain('docs/cookbooks');
        expect(message, testCase.label).not.toContain('A fresh v0.2.0 installation is required.');
        expect(message, testCase.label).not.toContain('Storage Reinstall');
        expect(message, testCase.label).not.toContain('did not start');
        expect(message, testCase.label).not.toContain('is from an earlier release');
      };

      const bootErr = await admitDataRootForBoot(dataRoot).catch((error: unknown) => error);
      expect(bootErr, testCase.label).toBeInstanceOf(Error);
      assertPhrases((bootErr as Error).message);

      const prepErr = await prepareDatabases(dataRoot, {
        freshInitialization: false,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      }).catch((error: unknown) => error);
      expect(prepErr, testCase.label).toBeInstanceOf(Error);
      assertPhrases((prepErr as Error).message);

      let restoreErr: unknown;
      try {
        verifyCoreRestoreCopy(coreDbPath(dataRoot));
      } catch (error) {
        restoreErr = error;
      }
      expect(restoreErr, testCase.label).toBeInstanceOf(Error);
      assertPhrases((restoreErr as Error).message);

      expect(readFileSync(coreDbPath(dataRoot)).equals(before), testCase.label).toBe(true);
    }
  });

  it('refuses unknown, changed, gapped, schema-mismatched, and later-version NanoHost databases at boot and restore without writing a byte', async () => {
    const v2Workdir = makeUpgradedWorkdir([STEP1, STEP2]);
    const v1Workdir = makeUpgradedWorkdir([STEP1]);

    const mutations: ReadonlyArray<{
      readonly label: string;
      readonly checkWorkdir: string;
      readonly mutate: (dataRoot: string) => Promise<void>;
      readonly expectedMessage: RegExp;
    }> = [
      {
        label: 'unknown migration',
        checkWorkdir: v2Workdir,
        mutate: async (dataRoot) => {
          const nh = new Database(serverStoragePath(dataRoot, 'nanohost'));
          try {
            const latest = nh
              .prepare('SELECT MAX(created_at) AS maxWhen FROM __drizzle_migrations')
              .get() as { maxWhen: number };
            nh.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
              'f'.repeat(64),
              latest.maxWhen + 12_345
            );
            nh.pragma('wal_checkpoint(TRUNCATE)');
          } finally {
            nh.close();
          }
        },
        expectedMessage: /unknown migration/i,
      },
      {
        label: 'changed migration',
        checkWorkdir: v2Workdir,
        mutate: async (dataRoot) => {
          await withCwd(v1Workdir, async () => {
            await prepareDatabases(dataRoot, {
              freshInitialization: false,
              releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
            });
          });
          const nh = new Database(serverStoragePath(dataRoot, 'nanohost'));
          try {
            const last = nh
              .prepare(
                'SELECT created_at AS createdAt FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1'
              )
              .get() as { createdAt: number };
            const changed = nh
              .prepare('UPDATE __drizzle_migrations SET hash = ? WHERE created_at = ?')
              .run('0'.repeat(64), last.createdAt);
            expect(changed.changes).toBe(1);
            nh.pragma('wal_checkpoint(TRUNCATE)');
          } finally {
            nh.close();
          }
        },
        expectedMessage: /modified migration|digest does not match/i,
      },
      {
        label: 'gap in migration order',
        checkWorkdir: v2Workdir,
        mutate: async (dataRoot) => {
          await withCwd(v2Workdir, async () => {
            await prepareDatabases(dataRoot, {
              freshInitialization: false,
              releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
            });
          });
          const nh = new Database(serverStoragePath(dataRoot, 'nanohost'));
          try {
            const rows = nh
              .prepare(
                'SELECT created_at AS createdAt FROM __drizzle_migrations ORDER BY created_at ASC'
              )
              .all() as { createdAt: number }[];
            const removed = nh
              .prepare('DELETE FROM __drizzle_migrations WHERE created_at = ?')
              .run(rows.at(-2)!.createdAt);
            expect(removed.changes).toBe(1);
            nh.pragma('wal_checkpoint(TRUNCATE)');
          } finally {
            nh.close();
          }
        },
        expectedMessage: /gap in the shipped migration order/i,
      },
      {
        label: 'schema mismatch against ledger',
        checkWorkdir: v1Workdir,
        mutate: async (dataRoot) => {
          const nh = new Database(serverStoragePath(dataRoot, 'nanohost'));
          try {
            nh.exec('CREATE TABLE `_stray_nh_table` (`id` text PRIMARY KEY NOT NULL);');
            nh.pragma('wal_checkpoint(TRUNCATE)');
          } finally {
            nh.close();
          }
        },
        expectedMessage: /schema does not match/i,
      },
      {
        label: 'later version',
        checkWorkdir: ORIGINAL_CWD,
        mutate: async (dataRoot) => {
          await withCwd(v1Workdir, async () => {
            await prepareDatabases(dataRoot, {
              freshInitialization: false,
              releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
            });
          });
        },
        expectedMessage: /newer version|beyond this release/i,
      },
    ];

    for (const testCase of mutations) {
      const { dataRoot } = await seedVersionNDeployment();
      await testCase.mutate(dataRoot);
      const nhPath = serverStoragePath(dataRoot, 'nanohost');
      const before = readFileSync(nhPath);

      await withCwd(testCase.checkWorkdir, async () => {
        // Boot isolates the bad NanoHost DB without modifying a byte.
        if (testCase.checkWorkdir !== ORIGINAL_CWD) {
          await prepareDatabases(dataRoot, {
            freshInitialization: false,
            releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
          });
          expect(isScopeAdmitted(dataRoot, 'extension', 'nanohost'), testCase.label).toBe(false);
          expect(
            scopeAuthorityFailure(dataRoot, 'extension', 'nanohost')?.reasonCategory,
            testCase.label
          ).toBe('unsupported');
        }
        const nh = new Database(nhPath, { fileMustExist: true, readonly: true });
        try {
          let thrown: unknown;
          try {
            readServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
          } catch (error) {
            thrown = error;
          }
          expect(thrown, testCase.label).toBeInstanceOf(Error);
          expect((thrown as Error).message, testCase.label).toMatch(testCase.expectedMessage);
        } finally {
          nh.close();
        }
        let restoreErr: unknown;
        try {
          verifyServerOwnerRestoreCopy(nhPath, 'nanohost');
        } catch (error) {
          restoreErr = error;
        }
        expect(restoreErr, testCase.label).toBeInstanceOf(Error);
        expect((restoreErr as Error).message, testCase.label).toMatch(testCase.expectedMessage);
      });

      expect(readFileSync(nhPath).equals(before), testCase.label).toBe(true);
    }
  });

  it('recovers cleanly when a start is interrupted mid-migration (uncommitted WAL or Core migrated before NanoHost)', async () => {
    const v1Workdir = makeUpgradedWorkdir([STEP1]);

    // 1. Uncommitted DDL frames left in core.sqlite-wal as after SIGKILL mid-migration.
    const { dataRoot: walRoot, userId } = await seedVersionNDeployment();
    const crashedRoot = tempDir('openkit-upgrade-wal-');
    cpSync(walRoot, crashedRoot, { recursive: true });
    const liveCore = new Database(coreDbPath(walRoot));
    try {
      liveCore.pragma('journal_mode = WAL');
      liveCore.exec(
        'BEGIN IMMEDIATE; CREATE TABLE `_interrupted_ddl` (`id` text PRIMARY KEY NOT NULL);'
      );
      cpSync(coreDbPath(walRoot), coreDbPath(crashedRoot));
      const walFile = `${coreDbPath(walRoot)}-wal`;
      if (existsSync(walFile)) cpSync(walFile, `${coreDbPath(crashedRoot)}-wal`);
      liveCore.exec('ROLLBACK');
    } finally {
      liveCore.close();
    }

    await withCwd(v1Workdir, async () => {
      expect(await admitDataRootForBoot(crashedRoot)).toBe(false);
      await prepareDatabases(crashedRoot, {
        freshInitialization: false,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      });
      const tables = readTables(coreDbPath(crashedRoot));
      expect(tables).toContain('_upgrade_proof_s1');
      expect(tables).not.toContain('_interrupted_ddl');
      const core = new Database(coreDbPath(crashedRoot), { fileMustExist: true, readonly: true });
      try {
        expect(core.prepare('SELECT id FROM users WHERE id = ?').get(userId)).toEqual({
          id: userId,
        });
      } finally {
        core.close();
      }
    });

    // 2. Crash after Core migrated to V1 while NanoHost stayed at V0: repeating start finishes NanoHost cleanly.
    const { dataRoot: splitRoot, targetId } = await seedVersionNDeployment();
    const nhV0Bytes = readFileSync(serverStoragePath(splitRoot, 'nanohost'));
    await withCwd(v1Workdir, async () => {
      await prepareDatabases(splitRoot, {
        freshInitialization: false,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      });
    });
    // Restore NanoHost back to its V0 file while Core remains at V1.
    rmSync(`${serverStoragePath(splitRoot, 'nanohost')}-wal`, { force: true });
    rmSync(`${serverStoragePath(splitRoot, 'nanohost')}-shm`, { force: true });
    writeFileSync(serverStoragePath(splitRoot, 'nanohost'), nhV0Bytes);

    await withCwd(v1Workdir, async () => {
      expect(await admitDataRootForBoot(splitRoot)).toBe(false);
      await prepareDatabases(splitRoot, {
        freshInitialization: false,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      });
      expect(readTables(serverStoragePath(splitRoot, 'nanohost'))).toContain('_upgrade_proof_s1');
      const nh = new Database(serverStoragePath(splitRoot, 'nanohost'), {
        fileMustExist: true,
        readonly: true,
      });
      try {
        expect(
          nh
            .prepare(
              'SELECT identity_id FROM nanohost_integration_identities WHERE identity_id = ?'
            )
            .get(targetId)
        ).toEqual({ identity_id: targetId });
      } finally {
        nh.close();
      }
    });
  });

  it('refuses to serve or seal live backups from an unmigrated Core or NanoHost database after start (Standard 5)', async () => {
    const { dataRoot } = await seedVersionNDeployment();
    const v1Workdir = makeUpgradedWorkdir([STEP1]);
    const coreBefore = readFileSync(coreDbPath(dataRoot));
    const nhBefore = readFileSync(serverStoragePath(dataRoot, 'nanohost'));

    await withCwd(v1Workdir, async () => {
      // Direct current-schema guards refuse both out-of-date databases.
      withReadOnlySqliteCopy(coreDbPath(dataRoot), (coreRo) => {
        expect(() => assertCurrentCoreSchema(coreRo, () => new Database(':memory:'))).toThrow(
          /behind the shipped schema|must be migrated/i
        );
      });
      withReadOnlySqliteCopy(serverStoragePath(dataRoot, 'nanohost'), (nhRo) => {
        expect(() =>
          assertCurrentServerOwnerSchema(nhRo, 'nanohost', () => new Database(':memory:'))
        ).toThrow(/recovery-required/);
      });

      // The storage worker refuses to open either out-of-date database to serve traffic.
      await expect(
        getCoreStorageClient(dataRoot).openDb(coreTarget(dataRoot))
      ).rejects.toMatchObject({
        name: 'ControlStoreWorkerError',
        code: 'owner-unsupported',
        commit: 'not-committed',
      });
      await expect(
        getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot))
      ).rejects.toMatchObject({
        name: 'ControlStoreWorkerError',
        code: 'owner-unsupported',
        commit: 'not-committed',
      });
      await shutdownAllCoreStorageClients();

      // Sealing a live backup of an unmigrated deployment is refused.
      const liveBackupRoot = join(tempDir('openkit-upgrade-seal-'), 'backup');
      const captured = await captureDataRoot({
        dataRoot,
        backupRoot: liveBackupRoot,
        earlier: null,
        isHeld: true,
      });
      await expect(
        sealDataRootBackup({
          backupId: 'drb_00000000-0000-72d0-89a7-67474a8170dc',
          backupRoot: liveBackupRoot,
          captured,
          startedAt: '2026-12-25T00:00:00.000Z',
        })
      ).rejects.toThrow(/Core cannot read the database/);
    });

    expect(readFileSync(coreDbPath(dataRoot)).equals(coreBefore)).toBe(true);
    expect(readFileSync(serverStoragePath(dataRoot, 'nanohost')).equals(nhBefore)).toBe(true);
  });
});
