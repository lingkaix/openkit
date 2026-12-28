// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { acquireDataRootLock, dataRootLockPath } from '../bootstrap/lock.js';
import { createBootId } from '../bootstrap/readiness.js';
import {
  assertEarlierReleaseRootRefused,
  bootConfigPath,
  legacyMixedServerConfigPath,
} from '../config/boot-config.js';
import { disposeCores, fixtureRoot, ok, startCore } from '../test-support/core-process.js';
import { coreDbPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';

const chmodRestore: { readonly path: string; readonly mode: number }[] = [];

afterEach(() => {
  for (const entry of chmodRestore.splice(0).reverse()) {
    try {
      chmodSync(entry.path, entry.mode);
    } catch {
      // ignore cleanup failures
    }
  }
});

afterAll(disposeCores);

/** Snapshot of directories, symlink targets, and regular-file SHA-256 digests under a root. */
function treeDigests(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const full = join(dir, entry.name);
      const rel = full.slice(root.length);
      if (entry.isDirectory()) {
        out[rel] = 'directory';
        walk(full);
      } else if (entry.isFile()) {
        out[rel] = `file:${createHash('sha256').update(readFileSync(full)).digest('hex')}`;
      } else if (entry.isSymbolicLink()) {
        out[rel] = `symlink:${readlinkSync(full)}`;
      }
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

/** Asserts the owner throws exact `unconverted_root_requires_stopped_conversion` (409). */
function assertOwnerEarlierReleaseCode(dataRoot: string, expectUnsafeMarker = false): void {
  let caught: unknown;
  try {
    assertEarlierReleaseRootRefused(dataRoot);
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({
    status: 409,
    code: 'unconverted_root_requires_stopped_conversion',
  });
  const message = (caught as Error).message;
  if (expectUnsafeMarker) assertUnreadableOrNonRegularServerConfigRefusal(message);
  else assertEarlierReleaseRootRefusal(message);
}

/** Asserts the design-confirm operator refusal for any root carrying regular `config/server.jsonc`. */
function assertEarlierReleaseRootRefusal(message: string): void {
  expect(message).toMatch(/This Data Root comes from an earlier release/i);
  expect(message).toMatch(/fresh install only/i);
  expect(message).toMatch(/Nothing was changed/i);
  expect(message).toMatch(/whole-Server backup made by this release/i);
}

/** Asserts the design-confirm fail-closed refusal for unreadable parent or non-regular `config/server.jsonc`. */
function assertUnreadableOrNonRegularServerConfigRefusal(message: string): void {
  expect(message).toMatch(
    /cannot be admitted because config\/server\.jsonc is unreadable or is not a regular file/i
  );
  expect(message).toMatch(/Nothing was changed/i);
}

/** Seeds a minimal rollback-journal Core SQLite DB so any accidental DB open changes journal bytes. */
function seedRollbackJournalCore(dataRoot: string): string {
  mkdirSync(join(dataRoot, 'server', 'db'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'server', 'layout.json'),
    JSON.stringify({ schemaVersion: 1, layoutVersion: 1, deploymentId: allocateEntityId('dep') })
  );
  const dbPath = coreDbPath(dataRoot);
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = DELETE');
    applyNativeScopeMigrations(db, 'core');
  } finally {
    db.close();
  }
  return dbPath;
}

describe('S2 full-boot mixed-root startup refusal (A-STO-43 / S2 §§4.6, 5.4)', () => {
  it('refuses a fileless local S2 root that acquires legacy config/server.jsonc alone during the config boot phase before parsing server.jsonc, creating templates, binding listeners, opening Vault, or consuming stale mode', async () => {
    const dataRoot = join(await fixtureRoot(), 'data');

    // 1. Boot a real fileless local Core process and persist an S2 SQLite config head.
    const first = await startCore({ dataRoot });
    let workspaceId: string;
    let committedRevisionId: string;
    try {
      const wsBody = ok(
        await first.call('workspace.create', {
          name: 'Full Boot Mixed WS',
        })
      );
      workspaceId = wsBody.id as string;

      const wsKey = {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      };
      const initialRead = ok(await first.call('config.read', { key: wsKey }));
      expect(typeof initialRead.currentRevisionId).toBe('string');

      const applyRequestId = randomUUID();
      const applied = ok(
        await first.call(
          'config.apply',
          {
            requestId: applyRequestId,
            key: wsKey,
            targetGeneration: initialRead.targetGeneration,
            expectedRevisionId: initialRead.currentRevisionId,
            text: JSON.stringify({
              schemaVersion: 2,
              channels: 'off',
              agents: [],
              internalRoles: [],
              roots: [],
            }),
            remove: false,
            reason: 'Persist S2 workspace.settings head on fileless local root',
          },
          undefined,
          applyRequestId
        )
      );
      committedRevisionId = applied.revisionId as string;
    } finally {
      expect(await first.stop()).toBe(0);
    }

    // Confirm fileless local S2 root has neither boot.jsonc, server.jsonc, nor legacy templates.
    expect(existsSync(bootConfigPath(dataRoot))).toBe(false);
    expect(existsSync(legacyMixedServerConfigPath(dataRoot))).toBe(false);
    expect(existsSync(join(dataRoot, 'config', 'gateway.jsonc'))).toBe(false);
    expect(existsSync(join(dataRoot, 'config', 'model-presets.jsonc'))).toBe(false);
    expect(existsSync(join(dataRoot, 'config', 'internal-role-profiles.jsonc'))).toBe(false);
    expect(
      existsSync(join(dataRoot, 'config', 'agents'))
        ? readdirSync(join(dataRoot, 'config', 'agents'))
        : []
    ).toEqual([]);

    // 2. Introduce legacy config/server.jsonc ALONE carrying stale server mode, an invalid Vault
    //    key path, and an unbindable privileged port. If full boot parsed server.jsonc or reached
    //    auth-secret / listener / Vault / template setup before refusing, a different error or
    //    side effect would occur.
    const strayLegacyPath = legacyMixedServerConfigPath(dataRoot);
    const strayLegacyBytes = `${JSON.stringify(
      {
        schemaVersion: 1,
        mode: 'server',
        server: { bind: { host: '127.0.0.1', port: 1 } },
        vault: { encryptedFile: { keyFilePath: join(dataRoot, 'nonexistent-legacy-vault.key') } },
      },
      null,
      2
    )}\n`;
    mkdirSync(join(dataRoot, 'config'), { recursive: true });
    writeFileSync(strayLegacyPath, strayLegacyBytes);

    // 3. Full real Core boot MUST fail closed during data-root-admission with the earlier-release
    //    refusal (code unconverted_root_requires_stopped_conversion) BEFORE any legacy template,
    //    auth secret, listener, Vault, or recovery step runs.
    assertOwnerEarlierReleaseCode(dataRoot);
    let bootFailureMessage = '';
    try {
      await startCore({
        dataRoot,
        env: { OPENKIT_CORE_MODE: '' },
      });
      throw new Error(
        'Expected full Core boot to refuse earlier-release marker on fileless S2 root.'
      );
    } catch (error) {
      bootFailureMessage = error instanceof Error ? error.message : String(error);
    }
    expect(bootFailureMessage).toContain('critical phase "data-root-admission"');
    assertEarlierReleaseRootRefusal(bootFailureMessage);
    expect(bootFailureMessage).not.toContain('BETTER_AUTH_SECRET');
    expect(bootFailureMessage).not.toContain('nonexistent-legacy-vault.key');

    // Legacy template seeding did not run, and config/server.jsonc bytes are untouched.
    expect(existsSync(join(dataRoot, 'config', 'gateway.jsonc'))).toBe(false);
    expect(existsSync(join(dataRoot, 'config', 'model-presets.jsonc'))).toBe(false);
    expect(existsSync(join(dataRoot, 'config', 'internal-role-profiles.jsonc'))).toBe(false);
    expect(
      existsSync(join(dataRoot, 'config', 'agents'))
        ? readdirSync(join(dataRoot, 'config', 'agents'))
        : []
    ).toEqual([]);
    expect(readFileSync(strayLegacyPath, 'utf8')).toBe(strayLegacyBytes);

    // 4. Removing ONLY the stray config/server.jsonc lets full Core boot recover cleanly with the
    //    exact persisted S2 head intact and no lingering instance lock.
    rmSync(strayLegacyPath);
    const recovered = await startCore({ dataRoot });
    try {
      const health = await recovered.request('/api/health', { method: 'GET' });
      expect(health.status).toBe(200);
      const readAfter = ok(
        await recovered.call('config.read', {
          key: {
            scopeKind: 'workspace',
            ownerId: workspaceId,
            kind: 'workspace.settings',
            instanceId: 'default',
          },
        })
      );
      expect(readAfter.currentRevisionId).toBe(committedRevisionId);
      expect(readAfter.document?.channels).toBe('off');
    } finally {
      expect(await recovered.stop()).toBe(0);
    }
  });

  it('refuses any root with config/server.jsonc before opening a database, keeping every byte identical across server.jsonc alone, beside boot.jsonc, symlink, non-regular entry, and unreadable config parent (consensus 3)', async () => {
    // 3a. Rollback-journal Core DB + config/server.jsonc alone: refused before any DB open or WAL creation.
    const aloneRoot = join(await fixtureRoot(), 'alone');
    const aloneDbPath = seedRollbackJournalCore(aloneRoot);
    mkdirSync(join(aloneRoot, 'config'), { recursive: true });
    writeFileSync(
      legacyMixedServerConfigPath(aloneRoot),
      `${JSON.stringify({ schemaVersion: 1, mode: 'local' })}\n`
    );
    const aloneBefore = treeDigests(aloneRoot);
    assertOwnerEarlierReleaseCode(aloneRoot);
    const aloneErr = await startCore({
      dataRoot: aloneRoot,
      env: { OPENKIT_CORE_MODE: '' },
    }).catch((error: unknown) => error);
    expect(aloneErr).toBeInstanceOf(Error);
    assertEarlierReleaseRootRefusal((aloneErr as Error).message);
    expect(existsSync(`${aloneDbPath}-wal`)).toBe(false);
    expect(existsSync(`${aloneDbPath}-shm`)).toBe(false);
    expect(treeDigests(aloneRoot)).toEqual(aloneBefore);

    // 3b. config/server.jsonc beside config/boot.jsonc: refused before any DB open, digests identical.
    const besideRoot = join(await fixtureRoot(), 'beside-boot');
    const besideDbPath = seedRollbackJournalCore(besideRoot);
    mkdirSync(join(besideRoot, 'config'), { recursive: true });
    writeFileSync(
      bootConfigPath(besideRoot),
      `${JSON.stringify({ schemaVersion: 1, mode: 'local' })}\n`
    );
    writeFileSync(
      legacyMixedServerConfigPath(besideRoot),
      `${JSON.stringify({ schemaVersion: 1, mode: 'local' })}\n`
    );
    const besideBefore = treeDigests(besideRoot);
    assertOwnerEarlierReleaseCode(besideRoot);
    const besideErr = await startCore({
      dataRoot: besideRoot,
      env: { OPENKIT_CORE_MODE: '' },
    }).catch((error: unknown) => error);
    expect(besideErr).toBeInstanceOf(Error);
    assertEarlierReleaseRootRefusal((besideErr as Error).message);
    expect(existsSync(`${besideDbPath}-wal`)).toBe(false);
    expect(existsSync(`${besideDbPath}-shm`)).toBe(false);
    expect(treeDigests(besideRoot)).toEqual(besideBefore);

    // 3c. Linked (symlink) config/server.jsonc: lstat refuses before DB open, root and link target unchanged.
    const linkParent = await fixtureRoot();
    const linkRoot = join(linkParent, 'symlink');
    const linkDbPath = seedRollbackJournalCore(linkRoot);
    const linkTarget = join(linkParent, 'outside.jsonc');
    const linkTargetBytes = '{"schemaVersion":1,"mode":"local"}\n';
    writeFileSync(linkTarget, linkTargetBytes);
    mkdirSync(join(linkRoot, 'config'), { recursive: true });
    symlinkSync(linkTarget, legacyMixedServerConfigPath(linkRoot));
    const linkBefore = treeDigests(linkRoot);
    assertOwnerEarlierReleaseCode(linkRoot, true);
    const linkErr = await startCore({
      dataRoot: linkRoot,
      env: { OPENKIT_CORE_MODE: '' },
    }).catch((error: unknown) => error);
    expect(linkErr).toBeInstanceOf(Error);
    assertUnreadableOrNonRegularServerConfigRefusal((linkErr as Error).message);
    expect(existsSync(`${linkDbPath}-wal`)).toBe(false);
    expect(existsSync(`${linkDbPath}-shm`)).toBe(false);
    expect(treeDigests(linkRoot)).toEqual(linkBefore);
    expect(readFileSync(linkTarget, 'utf8')).toBe(linkTargetBytes);

    // 3d. Non-regular (directory) config/server.jsonc: refuses closed before DB open, digests identical.
    const dirRoot = join(await fixtureRoot(), 'dir-entry');
    const dirDbPath = seedRollbackJournalCore(dirRoot);
    mkdirSync(legacyMixedServerConfigPath(dirRoot), { recursive: true });
    const dirBefore = treeDigests(dirRoot);
    assertOwnerEarlierReleaseCode(dirRoot, true);
    const dirErr = await startCore({
      dataRoot: dirRoot,
      env: { OPENKIT_CORE_MODE: '' },
    }).catch((error: unknown) => error);
    expect(dirErr).toBeInstanceOf(Error);
    assertUnreadableOrNonRegularServerConfigRefusal((dirErr as Error).message);
    expect(existsSync(`${dirDbPath}-wal`)).toBe(false);
    expect(existsSync(`${dirDbPath}-shm`)).toBe(false);
    expect(treeDigests(dirRoot)).toEqual(dirBefore);

    // 3e. Unreadable parent config/ directory: fails closed before DB open, entire root tree unchanged.
    const unreadableRoot = join(await fixtureRoot(), 'unreadable-parent');
    const unreadableDbPath = seedRollbackJournalCore(unreadableRoot);
    const configDir = join(unreadableRoot, 'config');
    mkdirSync(configDir, { recursive: true });
    const unreadableBefore = treeDigests(unreadableRoot);
    chmodSync(configDir, 0o000);
    chmodRestore.push({ path: configDir, mode: 0o700 });
    assertOwnerEarlierReleaseCode(unreadableRoot, true);
    const unreadableErr = await startCore({
      dataRoot: unreadableRoot,
      env: { OPENKIT_CORE_MODE: '' },
    }).catch((error: unknown) => error);
    expect(unreadableErr).toBeInstanceOf(Error);
    assertUnreadableOrNonRegularServerConfigRefusal((unreadableErr as Error).message);
    chmodSync(configDir, 0o700);
    expect(existsSync(`${unreadableDbPath}-wal`)).toBe(false);
    expect(existsSync(`${unreadableDbPath}-shm`)).toBe(false);
    expect(treeDigests(unreadableRoot)).toEqual(unreadableBefore);
  });

  it('refuses restore holds (.restore-in-progress and .restore-previous) before acquiring a contested Data Root lock (consensus 7)', async () => {
    for (const variant of [
      {
        name: 'in-progress',
        suffix: '.restore-in-progress',
        expectedMessage: /previous restore did not finish[\s\S]*Recovery is required/i,
        createMarker: (path: string) =>
          writeFileSync(
            path,
            JSON.stringify({
              backupId: 'bak_0195f000-0000-7000-8000-000000000007',
              startedAt: '2026-12-28T15:00:00.000Z',
            })
          ),
      },
      {
        name: 'previous',
        suffix: '.restore-previous',
        expectedMessage: /Restore predecessor already exists[\s\S]*Recovery is required/i,
        createMarker: (path: string) => mkdirSync(path, { recursive: true }),
      },
    ]) {
      const parent = await fixtureRoot();
      const dataRoot = join(parent, `held-root-${variant.name}`);
      const dbPath = seedRollbackJournalCore(dataRoot);
      const lockPath = dataRootLockPath(dataRoot);
      mkdirSync(dirname(lockPath), { recursive: true });
      const heldLock = acquireDataRootLock(dataRoot, { bootId: createBootId() });
      try {
        variant.createMarker(`${dataRoot}${variant.suffix}`);
        const before = treeDigests(dataRoot);
        const err = await startCore({ dataRoot }).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(variant.expectedMessage);
        expect((err as Error).message).not.toMatch(/already locked/i);
        expect(existsSync(lockPath)).toBe(true);
        expect(existsSync(`${dbPath}-wal`)).toBe(false);
        expect(treeDigests(dataRoot)).toEqual(before);
      } finally {
        heldLock.release();
      }
    }
  });

  it('reports the Data Root lock error first when a second Core starts on a locked root (consensus 8)', async () => {
    const dataRoot = join(await fixtureRoot(), 'locked-root');
    const first = await startCore({ dataRoot });
    try {
      // Even if config/server.jsonc appears while the first Core holds the lock, the second Core
      // hits the Data Root lock error before the earlier-release config/server.jsonc refusal.
      mkdirSync(join(dataRoot, 'config'), { recursive: true });
      writeFileSync(
        legacyMixedServerConfigPath(dataRoot),
        `${JSON.stringify({ schemaVersion: 1, mode: 'local' })}\n`
      );
      const secondErr = await startCore({
        dataRoot,
        env: { OPENKIT_CORE_MODE: '' },
      }).catch((error: unknown) => error);
      expect(secondErr).toBeInstanceOf(Error);
      expect((secondErr as Error).message).toMatch(/already locked/i);
    } finally {
      rmSync(legacyMixedServerConfigPath(dataRoot), { force: true });
      expect(await first.stop()).toBe(0);
    }
  });
});
