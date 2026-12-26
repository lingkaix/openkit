// openkit-test-platform: posix
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { listActiveNonRunOpenKitAccessTokenRecordsInTx } from '../auth/identity-tx.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import {
  disposeCores,
  ok,
  openSession,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  isBackupInspectionEnvironmentError,
  summarizeDataRootBackups,
} from '../workspace/data-root-backup.js';

afterAll(async () => {
  await disposeCores();
  await shutdownAllCoreStorageClients();
});

describe('security posture backup environment classification and SQL filtering', () => {
  it('propagates unwritable TMPDIR as an environment error instead of counting a valid backup as unreadable', async () => {
    const team = await seedTeam();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    let deploymentId: string;
    try {
      const admin = await openSession(core, 'administrator');
      ok(await core.call('backup.create', {}, admin.session));
      deploymentId = readDataRootLayoutMarker(team.dataRoot).deploymentId;
    } finally {
      await core.stop();
    }

    // With normal TMPDIR the fresh backup is admitted.
    const admitted = await summarizeDataRootBackups(team.dataRoot, deploymentId);
    expect(admitted.latestBackupAt).toBeTruthy();
    expect(admitted.unreadableNewerCount).toBe(0);

    // With an unwritable TMPDIR, temp-copy creation fails with EACCES and must propagate so
    // observeSecurityPosture reports backup_state_unknown rather than backup_data_root_unreadable.
    const blockedTmp = await mkdtemp(join(tmpdir(), 'openkit-blocked-tmp-'));
    await chmod(blockedTmp, 0o500);
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = blockedTmp;
    try {
      let caught: unknown;
      try {
        await summarizeDataRootBackups(team.dataRoot, deploymentId);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeDefined();
      expect(isBackupInspectionEnvironmentError(caught)).toBe(true);
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
      await chmod(blockedTmp, 0o700).catch(() => {});
      await rm(blockedTmp, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('filters out historical run tokens in SQL while keeping active and grace-window rotated tokens', () => {
    const queries: string[] = [];
    const tx = {
      all: <Row>(sql: string) => {
        queries.push(sql);
        return [] as Row[];
      },
      get: () => undefined,
    } as unknown as Parameters<typeof listActiveNonRunOpenKitAccessTokenRecordsInTx>[0];

    expect(listActiveNonRunOpenKitAccessTokenRecordsInTx(tx)).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('run_subject_json IS NULL');
    expect(queries[0]).toContain("status = 'active'");
    expect(queries[0]).toContain("status = 'rotated'");
    expect(queries[0]).toContain('revoked_at IS NULL');
  });

  it('classifies extended SQLITE_IOERR_* and SQLITE_CANTOPEN* codes as environment errors while keeping corruption unreadable', () => {
    for (const code of [
      'SQLITE_IOERR',
      'SQLITE_IOERR_WRITE',
      'SQLITE_IOERR_READ',
      'SQLITE_CANTOPEN',
      'SQLITE_CANTOPEN_FULLPATH',
    ]) {
      expect(isBackupInspectionEnvironmentError({ code }), code).toBe(true);
      expect(isBackupInspectionEnvironmentError(new Error('wrapped', { cause: { code } }))).toBe(
        true
      );
    }
    for (const code of ['SQLITE_CORRUPT', 'SQLITE_NOTADB', 'ENOENT']) {
      expect(isBackupInspectionEnvironmentError({ code }), code).toBe(false);
    }
  });
});
