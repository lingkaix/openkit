// openkit-test-platform: posix
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import { readAuthSecurityPostureOffMain } from '../auth/identity-storage.js';
import {
  insertOpenKitAccessTokenRecordInTx,
  revokeOpenKitAccessTokenRecordInTx,
  rotateOpenKitAccessTokenRecordInTx,
} from '../auth/identity-tx.js';
import { controlStoreFor } from '../storage/control-store.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { createStorageFixture, seedFixtureUsers } from '../storage/test-support/storage-fixture.js';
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
import { evaluateSecurityPosture } from './security-posture.js';

afterAll(async () => {
  await disposeCores();
  await shutdownAllCoreStorageClients();
});

describe('security posture backup environment classification and token inventory', () => {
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

  // A-IDN-7. The administrator needs to see every usable token during rotation.
  it('counts active tokens and predecessors in grace, excluding ended and revoked tokens', async () => {
    const ownerUserId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerUserId]);
    try {
      seedFixtureUsers(fixture);
      const store = controlStoreFor(fixture.core);
      const tokenId = allocateEntityId('tok');
      const successorId = allocateEntityId('tok');
      const at = (seconds: number) => new Date(Date.UTC(2027, 0, 1, 12, 0, seconds));
      const usable = async (seconds: number) => {
        const posture = await readAuthSecurityPostureOffMain(fixture.dataRoot, {
          serverMode: true,
          now: at(seconds),
        });
        return posture.accessTokens.usableCount;
      };
      store.write((tx) =>
        insertOpenKitAccessTokenRecordInTx(tx, {
          tokenId,
          tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
          ownerUserId,
          issuerRef: { kind: 'user', id: ownerUserId },
          principalRef: { kind: 'integration', id: tokenId },
          scope: 'user',
          workspaceIds: [],
          issuedAt: at(0).toISOString(),
          expiresAt: at(3600).toISOString(),
        })
      );
      expect(await usable(1)).toBe(1);
      store.write((tx) =>
        rotateOpenKitAccessTokenRecordInTx(tx, tokenId, {
          graceSeconds: 60,
          now: at(10),
          successor: {
            tokenId: successorId,
            tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
          },
        })
      );
      expect(await usable(69)).toBe(2);
      expect(await usable(71)).toBe(1);
      store.write((tx) => revokeOpenKitAccessTokenRecordInTx(tx, successorId, at(72)));
      expect(await usable(73)).toBe(0);
    } finally {
      await fixture.close();
    }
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

  it('surfaces legacy tool-server grants missing an approved destination as an action-required Vault posture finding (A-VLT-33)', () => {
    const report = evaluateSecurityPosture({
      now: new Date('2026-12-26T12:00:00.000Z'),
      mode: 'local',
      openKitConfig: {} as never,
      releaseIdentity: { releaseTag: 'v0.2.0', sourceCommit: 'abc1234', builtAt: null } as never,
      runtimeConfigStatus: { pendingRestart: [], lastReloadError: null } as never,
      appUpdateConfigured: false,
      listener: {
        app: { bindHost: '127.0.0.1', port: 3000, tlsEnabled: false, certificateNotAfter: null },
        nanoHost: null,
      } as never,
      auth: {
        bootstrapState: 'not-applicable',
        bootstrapExpiresAt: null,
        pendingRegistrationInviteCount: 0,
        activeUserCount: 1,
        activeSessionCount: 1,
        accessTokens: {
          usableCount: 0,
          usableAdminCount: 0,
          longLivedCount: 0,
          longLivedAdminCount: 0,
          expiringSoonCount: 0,
          longestLifetimeDays: null,
        },
      },
      nanoHostTokens: null,
      vaultHealth: 'available',
      vaultKeyFile: { state: 'not-configured', observedMode: null },
      vaultLegacyToolGrants: { state: 'ok', missingDestinationCount: 2 },
      dataRootBackups: { latestBackupAt: '2026-12-26T10:00:00.000Z', unreadableNewerCount: 0 },
      workspaceBackups: [],
      lastDailyReportAt: null,
    });
    expect(report.overall).toBe('attention');
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'vault_tool_grant_destination_missing',
        area: 'vault-file-mode',
        severity: 'action-required',
      })
    );
  });
});
