// openkit-test-platform: posix
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { connect as connectSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import { pauseAgentWork } from '../test-support/agent-work-pause.js';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  copyRoot,
  daysPastMidnight,
  disposeCores,
  freePort,
  mergeBootConfig,
  neverInReplies,
  ok,
  openSession,
  PASSWORD,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import { copyTeam } from '../test-support/stopped-team.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

const DAY_MS = 86_400_000;
const PAST_MIDNIGHT = daysPastMidnight();
const RELEASE_TAG = 'v0.2.0';
const OLDER_DATA_ROOT_ARCHIVE = fileURLToPath(
  new URL('../test-support/older-data-roots/v0.2.0-rc.4.tar.gz', import.meta.url)
);

async function applyServerRuntime(
  core: Core,
  caller: Caller,
  mutate: (doc: Record<string, unknown>) => Record<string, unknown>,
  reason: string
): Promise<void> {
  const current = await readStandingConfig(core, caller, SERVER_RUNTIME_KEY);
  await applyStandingConfig(
    core,
    caller,
    SERVER_RUNTIME_KEY,
    mutate((current.document ?? {}) as Record<string, unknown>),
    current,
    reason
  );
}

async function waitForAllWorkspaceBackups(core: Core, caller: Caller): Promise<void> {
  await expect
    .poll(
      async () => {
        const report = ok(await core.call('diagnostics.security-posture', {}, caller));
        return report.backupAge.workspaces.state;
      },
      { timeout: 60_000 }
    )
    .toBe('ok');
}

async function listDailyPostureEvents(core: Core, caller: Caller) {
  const { auditEvents } = ok(await core.call('audit.server-list', { limit: 100 }, caller));
  return auditEvents.filter(
    (event: { action: string }) => event.action === 'diagnostics.security-posture'
  ) as Array<{
    id: string;
    action: string;
    category: string;
    outcome: string;
    severity: string;
    resource: string | null;
    summary: string;
    actor: { kind: string; id: string } | null;
    createdAt: string;
  }>;
}

/** The reports that Core recorded for one UTC day. */
async function dailyPostureReports(core: Core, caller: Caller, day: string) {
  const events = await listDailyPostureEvents(core, caller);
  return events.filter((event) => event.resource === `security-posture:${day}`);
}

const utcDayOf = (core: Core) => new Date(core.now()).toISOString().slice(0, 10);

/** Creates a self-signed leaf certificate valid for `days` days for loopback TLS tests. */
async function createSelfSignedTlsPair(dir: string, days: number) {
  const certPath = join(dir, 'tls-cert.pem');
  const keyPath = join(dir, 'tls-key.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      String(days),
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' }
  );
  await chmod(keyPath, 0o600);
  return { certPath, keyPath };
}

let healthySeed: ReturnType<typeof createHealthyServerSeed> | undefined;

async function createHealthyServerSeed() {
  const team = await copyTeam();
  const core = await startCore({
    dataRoot: team.dataRoot,
    mode: 'server',
    identified: true,
    releaseTag: RELEASE_TAG,
  });
  try {
    const adminBearer: Caller = { authorization: `Bearer ${team.setup.token}` };
    await applyServerRuntime(
      core,
      adminBearer,
      (doc) => ({
        ...doc,
        server: {
          ...((doc.server as Record<string, unknown> | undefined) ?? {}),
          publicBaseUrl: WEB_ORIGIN,
        },
        auth: {
          ...((doc.auth as Record<string, unknown> | undefined) ?? {}),
          signup: { enabled: false },
        },
      }),
      'Configure HTTPS publicBaseUrl and disable open sign-up for healthy posture baseline.'
    );
  } finally {
    await core.stop();
  }
  return team;
}

/** Prepares a well-run server Data Root that reaches overall `ok` once backed up. */
async function seedHealthyServerRoot() {
  healthySeed ??= createHealthyServerSeed();
  const team = await healthySeed;
  return { ...team, dataRoot: await copyRoot(team.dataRoot) };
}

describe('Configuration posture report contract (gh-662; A-SEC-4, A-SEC-12)', () => {
  afterAll(async () => {
    await disposeCores();
  });

  it('Case 1: enforces administrator-only admission and leaks no secrets or host paths', async () => {
    const team = await seedHealthyServerRoot();
    const keyFilePath = await placeVaultKey(team.dataRoot);
    neverInReplies(keyFilePath, 'the Vault key file path');
    const core = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
      releaseTag: RELEASE_TAG,
    });
    try {
      const admin = await openSession(core, 'administrator');
      const member = await openSession(core, 'member');
      const { token } = ok(
        await core.call(
          'token.create',
          {
            scope: 'server-admin',
            ownerUserId: admin.userId,
            workspaceIds: [],
            expiresAt: new Date(Date.now() + 7 * DAY_MS).toISOString(),
          },
          admin.session
        )
      );
      neverInReplies(token, 'an access token secret');
      const bearer: Caller = { authorization: `Bearer ${token}` };

      const fromSession = await core.call('diagnostics.security-posture', {}, admin.session);
      const fromBearer = await core.call('diagnostics.security-posture', {}, bearer);
      expect(ok(fromSession).service).toBe('nanocore');
      expect(ok(fromBearer).service).toBe('nanocore');
      expect(fromSession.raw).not.toContain(PASSWORD);
      expect(fromSession.raw).not.toContain('okt_');
      expect(fromSession.raw).not.toContain(keyFilePath);
      expect(fromSession.raw).not.toContain(team.dataRoot);

      const fromMember = await core.call('diagnostics.security-posture', {}, member.session);
      expect(fromMember.status, fromMember.raw).toBe(403);
      expect(fromMember.body?.code).toBe('deployment_admin_required');

      const unauthenticated = await core.call('diagnostics.security-posture', {}, {});
      expect(unauthenticated.status, unauthenticated.raw).toBe(401);
    } finally {
      await core.stop();
    }
  });

  it('Case 2: reaches overall ok with zero findings on a well-run server, including short-lived tokens, Vault without a key file, and paused agent work as facts', async () => {
    const team = await seedHealthyServerRoot();
    // No keyFilePath configured (Vault stays locked / could be unlocked by key bytes) and agent work paused.
    const core = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
      releaseTag: RELEASE_TAG,
    });
    try {
      const admin = await openSession(core, 'administrator');
      await pauseAgentWork(core, admin, true);
      // Short-lived 5-day token must NOT warn (Rule A); locked Vault and pauseAgentWork must NOT warn (Rules B, C).
      ok(
        await core.call(
          'token.create',
          {
            scope: 'server-admin',
            ownerUserId: admin.userId,
            workspaceIds: [],
            expiresAt: new Date(Date.now() + 5 * DAY_MS).toISOString(),
          },
          admin.session
        )
      );
      ok(await core.call('backup.create', {}, admin.session));
      await waitForAllWorkspaceBackups(core, admin.session);

      const report = ok(await core.call('diagnostics.security-posture', {}, admin.session));
      expect(report.overall).toBe('ok');
      expect(report.unknownAreas).toEqual([]);
      expect(report.findings).toEqual([]);
      expect(report.tokenLifetime.accessTokens).toMatchObject({
        usableCount: expect.any(Number),
        longLivedCount: 0,
        longLivedAdminCount: 0,
        expiringSoonCount: expect.any(Number),
      });
      expect(report.tokenLifetime.accessTokens.expiringSoonCount).toBeGreaterThanOrEqual(1);
      expect(report.vaultFileMode).toMatchObject({
        vaultHealth: 'locked',
        keyFileConfigured: false,
        keyFile: { state: 'not-configured', observedMode: null },
      });
      expect(report.version).toMatchObject({
        releaseTag: RELEASE_TAG,
        buildKind: 'release',
        agentWorkPaused: true,
      });
    } finally {
      await core.stop();
    }
  });

  it('Case 3: reports listener, sign-up, TLS expiry, and single listener restart findings', async () => {
    const team = await copyTeam();
    const nanoHostPort = await freePort();
    const tlsDir = await mkdtemp(join(tmpdir(), 'openkit-posture-tls-'));
    const tls = await createSelfSignedTlsPair(tlsDir, 10);
    const nanoHostBoot = {
      identityId: 'nh_posture',
      bind: { host: '127.0.0.1', port: nanoHostPort },
      rendezvousUrl: `https://127.0.0.1:${nanoHostPort}`,
      credentialRef: 'slot:A',
      credentialSlots: {
        A: {
          secretPath: join(tlsDir, 'slot-a.secret'),
          companionPath: join(tlsDir, 'slot-a.companion'),
        },
        B: {
          secretPath: join(tlsDir, 'slot-b.secret'),
          companionPath: join(tlsDir, 'slot-b.companion'),
        },
      },
    };
    const isPortListening = (port: number): Promise<boolean> =>
      new Promise((resolve) => {
        const socket = connectSocket({ host: '127.0.0.1', port });
        socket.setTimeout(2_000);
        socket.once('connect', () => {
          socket.destroy();
          resolve(true);
        });
        socket.once('timeout', () => {
          socket.destroy();
          resolve(false);
        });
        socket.once('error', () => {
          socket.destroy();
          resolve(false);
        });
      });

    await mergeBootConfig(team.dataRoot, { nanohost: nanoHostBoot });

    const core = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
      releaseTag: RELEASE_TAG,
      env: {
        OPENKIT_TLS_CERT_FILE: tls.certPath,
        OPENKIT_TLS_KEY_FILE: tls.keyPath,
      },
    });
    try {
      const admin = await openSession(core, 'administrator');
      await applyServerRuntime(
        core,
        admin.session,
        (doc) => ({
          ...doc,
          auth: {
            ...((doc.auth as Record<string, unknown> | undefined) ?? {}),
            signup: { enabled: true },
          },
          server: {
            ...((doc.server as Record<string, unknown> | undefined) ?? {}),
            cors: { origins: ['http://remote-browser.example.invalid'] },
          },
        }),
        'Enable open sign-up and insecure HTTP CORS origin for posture findings.'
      );

      // Negative control: editing server.bind in config/boot.jsonc while PORT/OPENKIT_BIND_HOST
      // override it changes only the Boot document digest and must not emit listener_restart_pending.
      const nextAppPort = await freePort(new Set([nanoHostPort]));
      await mergeBootConfig(team.dataRoot, {
        server: { bind: { host: '127.0.0.1', port: nextAppPort } },
      });
      const maskedReport = ok(await core.call('diagnostics.security-posture', {}, admin.session));
      const maskedCodes = maskedReport.findings.map((finding: { code: string }) => finding.code);
      expect(maskedCodes).not.toContain('listener_restart_pending');
      expect(maskedCodes).not.toContain('version_config_restart_pending');
      expect(maskedReport.listener.restartPending).toBe(false);

      // Positive control: a valid effective NanoHost listener change in config/boot.jsonc
      // (preserving the rest of nanohost across shallow merge) reports listener_restart_pending
      // only, keeps all other findings, and keeps serving on the original binding without rebind.
      const nextNanoHostPort = await freePort(new Set([nanoHostPort, nextAppPort]));
      await mergeBootConfig(team.dataRoot, {
        nanohost: {
          ...nanoHostBoot,
          bind: { host: '127.0.0.1', port: nextNanoHostPort },
        },
      });

      const report = ok(await core.call('diagnostics.security-posture', {}, admin.session));
      const codes = report.findings.map((finding: { code: string }) => finding.code);
      expect(report.overall).toBe('attention');
      expect(codes).toContain('signup_open');
      expect(codes).toContain('listener_server_plaintext_public_url');
      expect(codes).toContain('listener_insecure_cors_origin');
      expect(codes).toContain('listener_nanohost_certificate_expiring');
      // Rule D: one pending restart on listener gives listener_restart_pending ONLY, not version_config_restart_pending.
      expect(codes).toContain('listener_restart_pending');
      expect(codes).not.toContain('version_config_restart_pending');
      expect(report.listener.restartPending).toBe(true);
      expect(report.listener.nanoHost?.certificateState).toBe('warning');
      expect(await isPortListening(nanoHostPort)).toBe(true);
      expect(await isPortListening(nextNanoHostPort)).toBe(false);

      // Undo control: restoring the original NanoHost listener in config/boot.jsonc clears the warning.
      await mergeBootConfig(team.dataRoot, { nanohost: nanoHostBoot });
      const undone = ok(await core.call('diagnostics.security-posture', {}, admin.session));
      const undoneCodes = undone.findings.map((finding: { code: string }) => finding.code);
      expect(undoneCodes).not.toContain('listener_restart_pending');
      expect(undoneCodes).not.toContain('version_config_restart_pending');
      expect(undone.listener.restartPending).toBe(false);
      expect(undoneCodes).toContain('signup_open');
      expect(await isPortListening(nanoHostPort)).toBe(true);
    } finally {
      await core.stop();
      await rm(tlsDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('Case 4: flags long-lived admin and non-admin tokens by total lifetime and clears them on revocation', async () => {
    const team = await seedHealthyServerRoot();
    let core = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
      releaseTag: RELEASE_TAG,
    });
    try {
      let admin = await openSession(core, 'administrator');
      const longAdmin = ok(
        await core.call(
          'token.create',
          {
            scope: 'server-admin',
            ownerUserId: admin.userId,
            workspaceIds: [],
            expiresAt: new Date(Date.now() + 180 * DAY_MS).toISOString(),
          },
          admin.session
        )
      );
      const longUser = ok(
        await core.call(
          'token.create',
          {
            scope: 'user',
            ownerUserId: team.member.userId,
            workspaceIds: [],
            expiresAt: new Date(Date.now() + 120 * DAY_MS).toISOString(),
          },
          admin.session
        )
      );
      ok(
        await core.call(
          'token.create',
          {
            scope: 'user',
            ownerUserId: team.member.userId,
            workspaceIds: [],
            expiresAt: new Date(Date.now() + 5 * DAY_MS).toISOString(),
          },
          admin.session
        )
      );

      const before = ok(await core.call('diagnostics.security-posture', {}, admin.session));
      const beforeCodes = before.findings.map((finding: { code: string }) => finding.code);
      expect(beforeCodes).toContain('token_long_lived_admin');
      expect(beforeCodes).toContain('token_long_lived');
      expect(before.tokenLifetime.accessTokens).toMatchObject({
        longLivedAdminCount: 1,
        longLivedCount: 2,
      });

      // Advance 60 days so the 120-day user token has only 60 days remaining (< 90d) while its total lifetime stays 120d (> 90d).
      await core.stop();
      core = await startCore({
        dataRoot: team.dataRoot,
        mode: 'server',
        identified: true,
        releaseTag: RELEASE_TAG,
        daysLater: 60,
      });
      admin = await openSession(core, 'administrator');
      const aged = ok(await core.call('diagnostics.security-posture', {}, admin.session));
      expect(aged.tokenLifetime.accessTokens).toMatchObject({
        longLivedAdminCount: 1,
        longLivedCount: 2,
      });

      // Keep a short-lived (5-day) admin token active on Day 60 so admin keeps deployment authority after revoking longAdmin.
      ok(
        await core.call(
          'token.create',
          {
            scope: 'server-admin',
            ownerUserId: admin.userId,
            workspaceIds: [],
            expiresAt: new Date(core.now() + 5 * DAY_MS).toISOString(),
          },
          admin.session
        )
      );
      ok(
        await core.call(
          'credential.revoke',
          { kind: 'access-token', id: longUser.record.tokenId },
          admin.session
        )
      );
      ok(
        await core.call(
          'credential.revoke',
          { kind: 'access-token', id: longAdmin.record.tokenId },
          admin.session
        )
      );

      const after = ok(await core.call('diagnostics.security-posture', {}, admin.session));
      const afterCodes = after.findings.map((finding: { code: string }) => finding.code);
      expect(afterCodes).not.toContain('token_long_lived_admin');
      expect(afterCodes).not.toContain('token_long_lived');
      expect(after.tokenLifetime.accessTokens).toMatchObject({
        longLivedAdminCount: 0,
        longLivedCount: 0,
      });
    } finally {
      await core.stop();
    }
  });

  it('Case 5: detects live Vault key-file mode drift while Vault stays unlocked', async () => {
    const team = await seedHealthyServerRoot();
    const keyFilePath = await placeVaultKey(team.dataRoot);
    neverInReplies(keyFilePath, 'the Vault key file path');
    const core = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
      releaseTag: RELEASE_TAG,
    });
    try {
      const admin = await openSession(core, 'administrator');
      const initial = ok(await core.call('diagnostics.security-posture', {}, admin.session));
      expect(initial.vaultFileMode).toMatchObject({
        vaultHealth: 'available',
        keyFileConfigured: true,
        keyFile: { state: 'ok', observedMode: '0600' },
      });

      await chmod(keyFilePath, 0o644);
      const drifted = await core.call('diagnostics.security-posture', {}, admin.session);
      expect(drifted.raw).not.toContain(keyFilePath);
      const body = ok(drifted);
      expect(body.vaultFileMode.vaultHealth).toBe('available');
      expect(body.vaultFileMode.keyFile).toEqual({ state: 'invalid-mode', observedMode: '0644' });
      expect(body.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'vault_key_file_unsafe', severity: 'action-required' }),
        ])
      );

      await chmod(keyFilePath, 0o600);
      const restored = ok(await core.call('diagnostics.security-posture', {}, admin.session));
      const restoredCodes = restored.findings.map((finding: { code: string }) => finding.code);
      expect(restoredCodes).not.toContain('vault_key_file_unsafe');
    } finally {
      await chmod(keyFilePath, 0o600).catch(() => undefined);
      await core.stop();
    }
  });

  it('Case 6: reports missing, stale, unreadable, and older-baseline backups without counting un-admitted backups as fresh', async () => {
    const team = await seedHealthyServerRoot();
    const core = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
      releaseTag: RELEASE_TAG,
    });
    let backupId: string;
    try {
      const admin = await openSession(core, 'administrator');
      const before = ok(await core.call('diagnostics.security-posture', {}, admin.session));
      expect(before.backupAge.dataRoot.state).toBe('none');
      expect(before.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'backup_data_root_missing',
            summary: expect.stringContaining('backup folder of this server'),
          }),
        ])
      );

      backupId = ok(await core.call('backup.create', {}, admin.session)).backupId;
      await waitForAllWorkspaceBackups(core, admin.session);
      const fresh = ok(await core.call('diagnostics.security-posture', {}, admin.session));
      expect(fresh.backupAge.dataRoot.state).toBe('ok');
      expect(fresh.backupAge.workspaces.state).toBe('ok');

      // Replace core.sqlite in the backup with a real older-release Core DB and re-seal the manifest
      // inventory digest so only restore database-baseline admission rejects it: must NOT count as fresh!
      const backupDir = join(`${team.dataRoot}.backups`, backupId);
      const oldCoreBytes = execFileSync(
        'tar',
        ['-xzOf', OLDER_DATA_ROOT_ARCHIVE, './server/db/core.sqlite'],
        { maxBuffer: 16 * 1024 * 1024 }
      );
      await writeFile(join(backupDir, 'server', 'db', 'core.sqlite'), oldCoreBytes);
      await rm(join(backupDir, 'server', 'db', 'core.sqlite-wal'), { force: true });
      await rm(join(backupDir, 'server', 'db', 'core.sqlite-journal'), { force: true });
      const manifestPath = join(backupDir, 'openkit-data-root-backup.json');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
        contentDigest: string;
        contentInventory: Array<{ path: string; bytes: number; digest: string }>;
      };
      const oldDigest = `sha256:${createHash('sha256').update(oldCoreBytes).digest('hex')}`;
      manifest.contentInventory = manifest.contentInventory
        .filter(
          (entry) =>
            entry.path !== 'server/db/core.sqlite-wal' &&
            entry.path !== 'server/db/core.sqlite-journal'
        )
        .map((entry) =>
          entry.path === 'server/db/core.sqlite'
            ? { ...entry, bytes: oldCoreBytes.byteLength, digest: oldDigest }
            : entry
        );
      manifest.contentDigest = `sha256:${createHash('sha256')
        .update(JSON.stringify(manifest.contentInventory))
        .digest('hex')}`;
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      const refusedBaseline = ok(
        await core.call('diagnostics.security-posture', {}, admin.session)
      );
      expect(refusedBaseline.backupAge.dataRoot.state).toBe('none');
      expect(refusedBaseline.backupAge.dataRoot.unreadableNewerCount).toBeGreaterThanOrEqual(1);
      expect('readableCount' in refusedBaseline.backupAge.dataRoot).toBe(false);
      expect(refusedBaseline.findings.map((f: { code: string }) => f.code)).toContain(
        'backup_data_root_unreadable'
      );

      // Creating a fresh valid backup beside the older refused one clears backup_data_root_unreadable
      // because backups older than the newest admitted backup are not findings.
      ok(
        await core.call(
          'token.create',
          {
            scope: 'server-admin',
            ownerUserId: admin.userId,
            workspaceIds: [],
            expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString(),
          },
          admin.session
        )
      );
      ok(await core.call('backup.create', {}, admin.session));
      const recovered = ok(await core.call('diagnostics.security-posture', {}, admin.session));
      expect(recovered.backupAge.dataRoot.state).toBe('ok');
      expect(recovered.backupAge.dataRoot.unreadableNewerCount).toBe(0);
      expect(recovered.findings.map((f: { code: string }) => f.code)).not.toContain(
        'backup_data_root_unreadable'
      );
    } finally {
      await core.stop();
    }

    // Corrupt a stray Workspace backup entry newer than the latest good backup and advance 9 days so data-root backup is stale (> 7d).
    const strayDir = join(
      team.dataRoot,
      'server',
      'backups',
      'workspaces',
      team.workspaceId,
      'wsbak_unreadable'
    );
    await mkdir(strayDir, { recursive: true });
    await writeFile(join(strayDir, 'manifest.json'), '{not-json');

    const laterCore = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
      releaseTag: RELEASE_TAG,
      daysLater: 9,
    });
    try {
      const admin = await openSession(laterCore, 'administrator');
      const stale = ok(await laterCore.call('diagnostics.security-posture', {}, admin.session));
      const codes = stale.findings.map((finding: { code: string }) => finding.code);
      expect(stale.backupAge.dataRoot.state).toBe('stale');
      expect(stale.backupAge.dataRoot.unreadableNewerCount).toBe(0);
      expect(stale.backupAge.workspaces.unreadableNewerBackupCount).toBe(1);
      expect(codes).toContain('backup_data_root_stale');
      expect(codes).toContain('backup_workspace_unreadable');
      expect(codes).not.toContain('backup_data_root_unreadable');
      expect(
        stale.findings.find((f: { code: string }) => f.code === 'backup_workspace_unreadable')
          ?.summary
      ).toContain('audit.server-list');

      // Once a newer admitted Workspace backup exists, older unreadable or un-admitted Workspace
      // backups (whether broken-seal or pre-reset/corrupt SQLite) do not trigger backup_workspace_unreadable.
      await rm(strayDir, { recursive: true, force: true });
      const shelfDir = join(team.dataRoot, 'server', 'backups', 'workspaces', team.workspaceId);
      const olderBackupId = (await readdir(shelfDir)).find((name) => !name.startsWith('.'));
      expect(olderBackupId).toBeTruthy();
      const freshBackupId = allocateEntityId('wsbak');
      ok(
        await laterCore.call(
          'workspace.backup-capture',
          { workspaceId: team.workspaceId, backupId: freshBackupId, purpose: 'backup' },
          admin.session
        )
      );
      // Corrupt the older backup's SQLite database and recreate an older stray directory beside the newer good backup.
      await writeFile(join(shelfDir, olderBackupId!, 'workspace.sqlite'), 'corrupt-older-db');
      await mkdir(strayDir, { recursive: true });
      await writeFile(join(strayDir, 'manifest.json'), '{not-json');
      const oldTime = new Date(Date.now() - DAY_MS);
      await utimes(strayDir, oldTime, oldTime);

      const afterWsBackup = ok(
        await laterCore.call('diagnostics.security-posture', {}, admin.session)
      );
      expect(afterWsBackup.backupAge.workspaces.unreadableNewerBackupCount).toBe(0);
      expect(afterWsBackup.findings.map((f: { code: string }) => f.code)).not.toContain(
        'backup_workspace_unreadable'
      );
    } finally {
      await laterCore.stop();
    }
  });

  it('Case 7: flags unidentified and untagged source builds', async () => {
    const team = await seedHealthyServerRoot();
    const unidentifiedCore = await startCore({
      dataRoot: await copyRoot(team.dataRoot),
      mode: 'server',
      identified: false,
    });
    try {
      const admin = await openSession(unidentifiedCore, 'administrator');
      const report = ok(
        await unidentifiedCore.call('diagnostics.security-posture', {}, admin.session)
      );
      expect(report.version.buildKind).toBe('unknown');
      expect(report.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'version_unidentified_build',
            summary: expect.stringContaining('Deploy a tagged release before granting access.'),
          }),
        ])
      );
    } finally {
      await unidentifiedCore.stop();
    }

    const sourceCore = await startCore({
      dataRoot: await copyRoot(team.dataRoot),
      mode: 'server',
      identified: true,
    });
    try {
      const admin = await openSession(sourceCore, 'administrator');
      const report = ok(await sourceCore.call('diagnostics.security-posture', {}, admin.session));
      expect(report.version.buildKind).toBe('source');
      expect(report.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'version_non_release_build',
            summary: expect.stringContaining('Deploy a tagged release before granting access.'),
          }),
        ])
      );
    } finally {
      await sourceCore.stop();
    }
  });

  it('Case 8: keeps an unknown area visible alongside a warning in both the API response and daily Audit summary', async () => {
    const team = await seedHealthyServerRoot();
    // Issue a 30-day server-admin token on day 0 so the day-1 restart has valid admin authority and a fresh UTC day for the daily Audit event.
    const setupCore = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
      releaseTag: RELEASE_TAG,
    });
    let adminBearer: Caller;
    try {
      const admin = await openSession(setupCore, 'administrator');
      const { token } = ok(
        await setupCore.call(
          'token.create',
          {
            scope: 'server-admin',
            ownerUserId: admin.userId,
            workspaceIds: [],
            expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString(),
          },
          admin.session
        )
      );
      adminBearer = { authorization: `Bearer ${token}` };
      await applyServerRuntime(
        setupCore,
        admin.session,
        (doc) => ({
          ...doc,
          auth: {
            ...((doc.auth as Record<string, unknown> | undefined) ?? {}),
            signup: { enabled: true },
          },
        }),
        'Enable open sign-up so day-1 posture audit records both warning and unknown area.'
      );
    } finally {
      await setupCore.stop();
    }

    // Replace `<dataRoot>.backups` with a regular file so backup inspection fails closed as unknown.
    const backupRoot = `${team.dataRoot}.backups`;
    await rm(backupRoot, { recursive: true, force: true });
    await writeFile(backupRoot, 'not-a-directory');

    const core = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
      releaseTag: RELEASE_TAG,
      daysLater: PAST_MIDNIGHT + 1,
    });
    const tomorrow = utcDayOf(core);
    try {
      const report = ok(await core.call('diagnostics.security-posture', {}, adminBearer));
      expect(report.overall).toBe('attention');
      expect(report.unknownAreas).toContain('backup-age');
      expect(report.backupAge.dataRoot.state).toBe('unknown');
      expect(report.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'signup_open', severity: 'warning' }),
          expect.objectContaining({ code: 'backup_state_unknown', severity: 'unknown' }),
        ])
      );
      // Other areas remain populated.
      expect(report.signup.selfSignUpEnabled).toBe(true);
      expect(report.version.releaseTag).toBe(RELEASE_TAG);

      await expect
        .poll(
          async () =>
            (await listDailyPostureEvents(core, adminBearer)).some(
              (event) => event.resource === `security-posture:${tomorrow}`
            ),
          { timeout: 30_000 }
        )
        .toBe(true);
      const audit = (await listDailyPostureEvents(core, adminBearer)).find(
        (event) => event.resource === `security-posture:${tomorrow}`
      );
      expect(audit).toMatchObject({
        action: 'diagnostics.security-posture',
        outcome: 'succeeded',
        severity: 'warning',
      });
      expect(audit?.summary).toContain('signup_open');
      expect(audit?.summary).toContain('unknown areas: backup-age');
    } finally {
      await core.stop();
      await rm(backupRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('Case 9: records one daily Audit report per UTC day, stays idempotent across same-day restarts, and rolls over the next UTC day', async () => {
    const team = await seedHealthyServerRoot();
    const first = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
      releaseTag: RELEASE_TAG,
      daysLater: PAST_MIDNIGHT,
    });
    const today = utcDayOf(first);
    let adminBearer: Caller;
    try {
      const admin = await openSession(first, 'administrator');
      const { token } = ok(
        await first.call(
          'token.create',
          {
            scope: 'server-admin',
            ownerUserId: admin.userId,
            workspaceIds: [],
            expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString(),
          },
          admin.session
        )
      );
      adminBearer = { authorization: `Bearer ${token}` };

      await expect
        .poll(() => dailyPostureReports(first, adminBearer, today), { timeout: 30_000 })
        .toHaveLength(1);
      const [event1] = await dailyPostureReports(first, adminBearer, today);
      expect(event1).toMatchObject({
        action: 'diagnostics.security-posture',
        category: 'system',
        outcome: 'succeeded',
        actor: { kind: 'system', id: 'security-posture' },
      });
      expect(event1?.summary).not.toContain(team.dataRoot);

      const read1 = ok(await first.call('diagnostics.security-posture', {}, adminBearer));
      expect(read1.lastDailyReportAt).toBeTruthy();
    } finally {
      await first.stop();
    }

    // Same-day restart must NOT write a duplicate; stopping sameDay awaits dailyPosture.stop() and its initial runOnce().
    const sameDay = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
      releaseTag: RELEASE_TAG,
      daysLater: PAST_MIDNIGHT,
    });
    try {
      ok(await sameDay.call('diagnostics.security-posture', {}, adminBearer));
      expect(await dailyPostureReports(sameDay, adminBearer, today)).toHaveLength(1);
    } finally {
      await sameDay.stop();
    }

    // Next UTC day writes a second report for tomorrow's date.
    const nextDay = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
      releaseTag: RELEASE_TAG,
      daysLater: PAST_MIDNIGHT + 1,
    });
    const tomorrow = utcDayOf(nextDay);
    try {
      await expect
        .poll(() => dailyPostureReports(nextDay, adminBearer, tomorrow), { timeout: 30_000 })
        .toHaveLength(1);
      expect(await dailyPostureReports(nextDay, adminBearer, today)).toHaveLength(1);
      const read2 = ok(await nextDay.call('diagnostics.security-posture', {}, adminBearer));
      expect(read2.lastDailyReportAt?.slice(0, 10)).toBe(tomorrow);
    } finally {
      await nextDay.stop();
    }
  });
});
