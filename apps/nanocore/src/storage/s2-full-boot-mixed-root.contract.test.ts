// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { bootConfigPath, legacyMixedServerConfigPath } from '../config/boot-config.js';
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

/** SHA-256 digest map of every regular file under a root (skipping unreadable entries cleanly). */
function treeDigests(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const full = join(dir, entry.name);
      const rel = full.slice(root.length);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile())
        out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
      else if (entry.isSymbolicLink()) out[rel] = 'symlink';
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

/** Asserts the design-confirm operator refusal for any root carrying `config/server.jsonc`. */
function assertEarlierReleaseRefusal(message: string): void {
  expect(message).toMatch(/earlier release/i);
  expect(message).toMatch(/fresh install/i);
  expect(message).toMatch(/nothing.*changed|was not changed|unchanged/i);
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
            targetGeneration: 'gen_1',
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

    // 3. Full real Core boot MUST fail closed during the critical "config" phase with
    //    unconverted_mixed_root BEFORE any legacy template, auth secret, listener, Vault, or
    //    recovery step runs.
    let bootFailureMessage = '';
    try {
      await startCore({
        dataRoot,
        env: { OPENKIT_CORE_MODE: '' },
      });
      throw new Error('Expected full Core boot to refuse mixed fileless S2 root.');
    } catch (error) {
      bootFailureMessage = error instanceof Error ? error.message : String(error);
    }
    expect(bootFailureMessage).toContain('critical phase "config"');
    expect(bootFailureMessage).toContain('unconverted mixed config/server.jsonc');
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
    const aloneErr = await startCore({
      dataRoot: aloneRoot,
      env: { OPENKIT_CORE_MODE: '' },
    }).catch((error: unknown) => error);
    expect(aloneErr).toBeInstanceOf(Error);
    assertEarlierReleaseRefusal((aloneErr as Error).message);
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
    const besideErr = await startCore({
      dataRoot: besideRoot,
      env: { OPENKIT_CORE_MODE: '' },
    }).catch((error: unknown) => error);
    expect(besideErr).toBeInstanceOf(Error);
    assertEarlierReleaseRefusal((besideErr as Error).message);
    expect(existsSync(`${besideDbPath}-wal`)).toBe(false);
    expect(existsSync(`${besideDbPath}-shm`)).toBe(false);
    expect(treeDigests(besideRoot)).toEqual(besideBefore);

    // 3c. Linked (symlink) config/server.jsonc: lstat refuses before DB open, digests identical.
    const linkParent = await fixtureRoot();
    const linkRoot = join(linkParent, 'symlink');
    const linkDbPath = seedRollbackJournalCore(linkRoot);
    const linkTarget = join(linkParent, 'outside.jsonc');
    writeFileSync(linkTarget, '{"schemaVersion":1,"mode":"local"}\n');
    mkdirSync(join(linkRoot, 'config'), { recursive: true });
    symlinkSync(linkTarget, legacyMixedServerConfigPath(linkRoot));
    const linkBefore = treeDigests(linkRoot);
    const linkErr = await startCore({
      dataRoot: linkRoot,
      env: { OPENKIT_CORE_MODE: '' },
    }).catch((error: unknown) => error);
    expect(linkErr).toBeInstanceOf(Error);
    expect(existsSync(`${linkDbPath}-wal`)).toBe(false);
    expect(existsSync(`${linkDbPath}-shm`)).toBe(false);
    expect(treeDigests(linkRoot)).toEqual(linkBefore);

    // 3d. Non-regular (directory) config/server.jsonc: refuses closed before DB open, digests identical.
    const dirRoot = join(await fixtureRoot(), 'dir-entry');
    const dirDbPath = seedRollbackJournalCore(dirRoot);
    mkdirSync(legacyMixedServerConfigPath(dirRoot), { recursive: true });
    const dirBefore = treeDigests(dirRoot);
    const dirErr = await startCore({
      dataRoot: dirRoot,
      env: { OPENKIT_CORE_MODE: '' },
    }).catch((error: unknown) => error);
    expect(dirErr).toBeInstanceOf(Error);
    expect(existsSync(`${dirDbPath}-wal`)).toBe(false);
    expect(existsSync(`${dirDbPath}-shm`)).toBe(false);
    expect(treeDigests(dirRoot)).toEqual(dirBefore);

    // 3e. Unreadable parent config/ directory: fails closed before DB open, DB bytes unchanged.
    const unreadableRoot = join(await fixtureRoot(), 'unreadable-parent');
    const unreadableDbPath = seedRollbackJournalCore(unreadableRoot);
    const configDir = join(unreadableRoot, 'config');
    mkdirSync(configDir, { recursive: true });
    const dbBytesBefore = readFileSync(unreadableDbPath);
    chmodSync(configDir, 0o000);
    chmodRestore.push({ path: configDir, mode: 0o700 });
    const unreadableErr = await startCore({
      dataRoot: unreadableRoot,
      env: { OPENKIT_CORE_MODE: '' },
    }).catch((error: unknown) => error);
    expect(unreadableErr).toBeInstanceOf(Error);
    expect(existsSync(`${unreadableDbPath}-wal`)).toBe(false);
    expect(existsSync(`${unreadableDbPath}-shm`)).toBe(false);
    expect(readFileSync(unreadableDbPath)).toEqual(dbBytesBefore);
  });

  it('refuses a restore hold beside the Data Root before acquiring the Data Root lock (consensus 7)', async () => {
    const parent = await fixtureRoot();
    const dataRoot = join(parent, 'held-root');
    const dbPath = seedRollbackJournalCore(dataRoot);
    const holdPath = `${dataRoot}.restore-in-progress`;
    writeFileSync(
      holdPath,
      JSON.stringify({
        backupId: 'bak_0195f000-0000-7000-8000-000000000007',
        startedAt: '2026-12-28T15:00:00.000Z',
      })
    );
    const before = treeDigests(dataRoot);
    const err = await startCore({ dataRoot }).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/restore/i);
    expect((err as Error).message).not.toMatch(/already locked/i);
    expect(existsSync(join(dataRoot, 'server', 'nanocore.lock'))).toBe(false);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(treeDigests(dataRoot)).toEqual(before);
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

  it('drains and closes the temporary Storage Worker before prepareDatabases on unconverted legacy startup, blocks preparation on close failure, and retains lock ownership through process end', async () => {
    /**
     * Instruments compiled boot modules in the child process without changing production behavior:
     * records exact ordering of `shutdownCoreStorageClient`, `prepareDatabases`, and `lock.release`,
     * and optionally injects a failure on the early Storage Worker close.
     */
    const withBootOrderObserver = (traceFile: string, failEarlyClose: boolean): string => {
      const traceLit = JSON.stringify(traceFile);
      const source = `
import { registerHooks } from 'node:module';
const traceFile = ${traceLit};
const failClose = ${JSON.stringify(failEarlyClose)};
registerHooks({
  load(url, context, next) {
    if (url.includes('/node_modules/')) return next(url, context);
    if (url.endsWith('/storage/core-write-entry.js')) {
      const real = JSON.stringify(url + '?real');
      return {
        format: 'module',
        shortCircuit: true,
        source: [
          "import { appendFileSync } from 'node:fs';",
          'import * as realMod from ' + real + ';',
          'export * from ' + real + ';',
          'let closeCalls = 0;',
          'export async function shutdownCoreStorageClient(...args) {',
          '  closeCalls += 1;',
          '  if (' + String(failClose) + ' && closeCalls === 1) {',
          '    appendFileSync(' + JSON.stringify(traceFile) + ', ' + JSON.stringify('shutdownCoreStorageClient:failed\\n') + ');',
          "    throw new Error('injected_early_storage_close_failure');",
          '  }',
          '  const out = await realMod.shutdownCoreStorageClient(...args);',
          '  appendFileSync(' + JSON.stringify(traceFile) + ', ' + JSON.stringify('shutdownCoreStorageClient:ok\\n') + ');',
          '  return out;',
          '}',
        ].join('\\n'),
      };
    }
    if (url.endsWith('/storage/boot-preparation.js')) {
      const real = JSON.stringify(url + '?real');
      return {
        format: 'module',
        shortCircuit: true,
        source: [
          "import { appendFileSync } from 'node:fs';",
          'import * as realMod from ' + real + ';',
          'export * from ' + real + ';',
          'export async function prepareDatabases(...args) {',
          '  appendFileSync(' + JSON.stringify(traceFile) + ', ' + JSON.stringify('prepareDatabases:start\\n') + ');',
          '  return await realMod.prepareDatabases(...args);',
          '}',
        ].join('\\n'),
      };
    }
    if (url.endsWith('/bootstrap/lock.js')) {
      const real = JSON.stringify(url + '?real');
      return {
        format: 'module',
        shortCircuit: true,
        source: [
          "import { appendFileSync } from 'node:fs';",
          'import * as realMod from ' + real + ';',
          'export * from ' + real + ';',
          'export function acquireDataRootLock(...args) {',
          '  const handle = realMod.acquireDataRootLock(...args);',
          '  appendFileSync(' + JSON.stringify(traceFile) + ', ' + JSON.stringify('lock:acquired\\n') + ');',
          '  return {',
          '    ...handle,',
          '    release() {',
          '      appendFileSync(' + JSON.stringify(traceFile) + ', ' + JSON.stringify('lock:released\\n') + ');',
          '      return handle.release();',
          '    },',
          '  };',
          '}',
        ].join('\\n'),
      };
    }
    return next(url, context);
  },
});`;
      return `--import=data:text/javascript,${encodeURIComponent(source)}`;
    };

    const rootDir = await fixtureRoot();
    const dataRoot = join(rootDir, 'data');

    // 1. Seed a genuine unconverted legacy Data Root (config/server.jsonc present from first boot,
    //    no boot.jsonc, zero persisted S2 config_heads).
    mkdirSync(join(dataRoot, 'config'), { recursive: true });
    writeFileSync(
      legacyMixedServerConfigPath(dataRoot),
      `${JSON.stringify({ schemaVersion: 1, mode: 'local' })}\n`
    );
    const seeded = await startCore({ dataRoot });
    expect(await seeded.stop()).toBe(0);

    // 2. Ordinary unconverted legacy startup: acquires lock, runs early S2 head probe, drains and
    //    closes the temporary Storage Worker STRICTLY BEFORE prepareDatabases runs, and boots ok.
    const okTraceFile = join(rootDir, 'order-ok.trace');
    const legacyBoot = await startCore({
      dataRoot,
      env: { NODE_OPTIONS: withBootOrderObserver(okTraceFile, false) },
    });
    try {
      const health = await legacyBoot.request('/api/health', { method: 'GET' });
      expect(health.status).toBe(200);
      const events = readFileSync(okTraceFile, 'utf8').trim().split('\n');
      const lockIdx = events.indexOf('lock:acquired');
      const closeIdx = events.indexOf('shutdownCoreStorageClient:ok');
      const prepIdx = events.indexOf('prepareDatabases:start');
      expect(lockIdx).toBeGreaterThanOrEqual(0);
      expect(closeIdx).toBeGreaterThan(lockIdx);
      expect(prepIdx).toBeGreaterThan(closeIdx);
    } finally {
      expect(await legacyBoot.stop()).toBe(0);
    }

    // 3. Injected early Storage Worker close error: blocks prepareDatabases, keeps original error
    //    visible in critical phase "config", and does NOT call lock.release() before process exit.
    const failTraceFile = join(rootDir, 'order-fail.trace');
    let failMessage = '';
    try {
      await startCore({
        dataRoot,
        env: { NODE_OPTIONS: withBootOrderObserver(failTraceFile, true) },
      });
      throw new Error('Expected boot to fail when early Storage Worker close fails.');
    } catch (error) {
      failMessage = error instanceof Error ? error.message : String(error);
    }
    expect(failMessage).toContain('critical phase "config"');
    expect(failMessage).toContain('injected_early_storage_close_failure');
    const failEvents = readFileSync(failTraceFile, 'utf8').trim().split('\n');
    expect(failEvents).toContain('lock:acquired');
    expect(failEvents).toContain('shutdownCoreStorageClient:failed');
    expect(failEvents).not.toContain('prepareDatabases:start');
    expect(failEvents).not.toContain('lock:released');

    // 4. After the failed process ends, the kernel has released flock and clean restart succeeds.
    const restarted = await startCore({ dataRoot });
    try {
      expect((await restarted.request('/api/health', { method: 'GET' })).status).toBe(200);
    } finally {
      expect(await restarted.stop()).toBe(0);
    }
  });
});
