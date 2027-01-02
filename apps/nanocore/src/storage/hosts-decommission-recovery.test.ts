// openkit-test-platform: posix
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { listServerAuditEvents, recordServerAuditEvent } from '../audit-events.js';
import { applyControlBetterAuthInTx } from '../auth/better-auth-native.js';
import { createNanoHostOperationImplementations } from '../hosts/nanohost-operations.js';
import type { ControlNanoHostTransportInput } from '../hosts/nanohost-transport-codecs.js';
import type { AdmittedNanoHostTransportStorage } from '../hosts/nanohost-transport-owner.js';
import { createNanoHostTransportSessionAuthority } from '../hosts/nanohost-transport-session.js';
import { getNanoHostTransportIdentityOffMain } from '../hosts/nanohost-transport-storage-ops.js';
import { prepareNanoHostTransportWriter } from '../hosts/nanohost-transport-token-store.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { controlStoreFor } from './control-store.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { readDataRootDeploymentId } from './db.js';
import { coreDbPath, ensureLayout, serverStoragePath } from './fs-layout.js';
import { applyNativeScopeMigrations, applyServerOwnerJournal } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { seedFixtureSession } from './test-support/storage-fixture.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const dir of tempDirs.splice(0)) {
    try {
      chmodSync(join(dir, 'slot-b'), 0o700);
    } catch {
      // Ignore if absent.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Fixture {
  readonly dataRoot: string;
  readonly deploymentId: string;
  readonly identityId: string;
  readonly adminUserId: string;
  readonly slotADir: string;
  readonly slotBDir: string;
  readonly config: OpenKitNanoHostConfig & { deploymentId: string };
  readonly context: AdmittedOperationContext;
  readonly sessionAuthority: ReturnType<typeof createNanoHostTransportSessionAuthority>;
  readonly makeOps: (overrides?: {
    readonly failFenceOnce?: boolean;
    readonly failAuditOnce?: boolean;
    readonly beforeAudit?: () => Promise<void>;
  }) => ReturnType<typeof createNanoHostOperationImplementations>;
}

function createSignoutFixture(): Fixture {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-signout-recovery-'));
  tempDirs.push(dataRoot);
  ensureLayout(dataRoot);
  const deploymentId = readDataRootDeploymentId(dataRoot);
  const adminUserId = allocateEntityId('usr');
  const identityId = 'host-signout-unit';

  const corePath = coreDbPath(dataRoot);
  mkdirSync(dirname(corePath), { recursive: true });
  const coreSqlite = new Database(corePath);
  try {
    applyNativeScopeMigrations(coreSqlite, 'core');
    const createdAt = new Date('2026-12-22T00:00:00.000Z');
    controlStoreFor(coreSqlite).write((tx) => {
      applyControlBetterAuthInTx(
        tx,
        {
          kind: 'human-create',
          requireBootstrap: false,
          record: {
            id: adminUserId,
            displayName: 'Admin',
            email: 'admin@example.test',
            emailVerified: false,
            image: null,
            createdAt,
            updatedAt: createdAt,
            kind: 'human',
            lastSeenAt: null,
            status: 'active',
            disabledAt: null,
          },
        },
        createdAt
      );
    });
    coreSqlite.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    coreSqlite.close();
  }
  const seededSession = seedFixtureSession(dataRoot, adminUserId, 'administrator');

  const nhPath = serverStoragePath(dataRoot, 'nanohost');
  mkdirSync(dirname(nhPath), { recursive: true });
  const nhDb = new Database(nhPath);
  try {
    applyServerOwnerJournal(nhDb, 'nanohost', () => new Database(':memory:'));
    nhDb.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    nhDb.close();
  }

  const slotADir = join(dataRoot, 'slot-a');
  const slotBDir = join(dataRoot, 'slot-b');
  mkdirSync(slotADir, { recursive: true, mode: 0o700 });
  mkdirSync(slotBDir, { recursive: true, mode: 0o700 });

  const config: OpenKitNanoHostConfig & { deploymentId: string } = {
    bind: { host: '127.0.0.1', port: 19_999 },
    credentialRef: 'nanohost-transport:unit',
    credentialSlots: {
      A: {
        secretPath: join(slotADir, 'A.token'),
        companionPath: join(slotADir, 'A.meta'),
      },
      B: {
        secretPath: join(slotBDir, 'B.token'),
        companionPath: join(slotBDir, 'B.meta'),
      },
    },
    deploymentId,
    identityId,
    rendezvousUrl: 'http://127.0.0.1:19999',
  };

  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const context: AdmittedOperationContext = {
    ...seededSession,
    recheckAdmission: async () => {},
  };

  const storage: AdmittedNanoHostTransportStorage = {
    dataRoot,
    owner: {} as AdmittedNanoHostTransportStorage['owner'],
    kernel: {},
  };

  const makeOps = (overrides?: {
    readonly failFenceOnce?: boolean;
    readonly failAuditOnce?: boolean;
    readonly beforeAudit?: () => Promise<void>;
  }) => {
    let failFence = overrides?.failFenceOnce ?? false;
    let failAudit = overrides?.failAuditOnce ?? false;
    const wrappedAuthority: typeof sessionAuthority = {
      ...sessionAuthority,
      fenceAuthoritative(id: string) {
        if (failFence) {
          failFence = false;
          throw new Error('Injected session-fence failure after commit.');
        }
        return sessionAuthority.fenceAuthoritative(id);
      },
    };
    return createNanoHostOperationImplementations({
      coreDb: { dataRoot },
      mode: 'server',
      nanoHostConfig: config,
      sessionAuthority: wrappedAuthority,
      nanoHostEnrollment: {
        storage: { state: 'ready', value: storage },
        commitEnroll: async ({ actor, ...enrollment }) => {
          const writer = await prepareNanoHostTransportWriter({ dataRoot });
          const res = await writer.submit({ ...enrollment, actor });
          if (res.kind !== 'record') throw new Error('Unexpected enroll result.');
          return res;
        },
      },
      administratorTransport: {
        storage: { state: 'ready', value: storage },
        submit: async (input: ControlNanoHostTransportInput) => {
          if (failAudit && input.kind === 'decommission-audit') {
            failAudit = false;
            throw new Error('Injected decommission-audit failure after slot clear.');
          }
          if (input.kind === 'decommission-audit') await overrides?.beforeAudit?.();
          const writer = await prepareNanoHostTransportWriter({ dataRoot });
          return writer.submit(input);
        },
      },
    });
  };

  return {
    dataRoot,
    deploymentId,
    identityId,
    adminUserId,
    slotADir,
    slotBDir,
    config,
    context,
    sessionAuthority,
    makeOps,
  };
}

async function enrollTwoSlots(fixture: Fixture) {
  const ops = fixture.makeOps();
  const expiresAt = '2099-01-01T00:00:00.000Z';
  await ops['nanohost.enroll'](
    { hostId: fixture.identityId, targetSlot: 'A', expiresAt },
    fixture.context
  );
  await ops['nanohost.token-issue'](
    { hostId: fixture.identityId, targetSlot: 'B', expiresAt },
    fixture.context
  );
  expect(existsSync(fixture.config.credentialSlots.A.secretPath)).toBe(true);
  expect(existsSync(fixture.config.credentialSlots.B.secretPath)).toBe(true);
}

describe('nanohost.decommission post-commit failure recovery (per-stage)', () => {
  it('finishes after a post-commit failure at session fencing with exact count and one Audit event', async () => {
    const fixture = createSignoutFixture();
    await enrollTwoSlots(fixture);
    const ops = fixture.makeOps({ failFenceOnce: true });

    await expect(
      ops['nanohost.decommission']({ hostId: fixture.identityId }, fixture.context)
    ).rejects.toThrow('Injected session-fence failure after commit.');

    expect(existsSync(fixture.config.credentialSlots.A.secretPath)).toBe(true);
    expect(existsSync(fixture.config.credentialSlots.B.secretPath)).toBe(true);
    const auditsMid = (await listServerAuditEvents(fixture.dataRoot, CORE_CALLER)).filter(
      (e) => e.action === 'nanohost.transport.decommission'
    );
    expect(auditsMid).toHaveLength(0);

    const finished = await ops['nanohost.decommission'](
      { hostId: fixture.identityId },
      fixture.context
    );
    expect(finished).toEqual({
      identityId: fixture.identityId,
      revokedTokenCount: 2,
      status: 'decommissioned',
    });
    expect(existsSync(fixture.config.credentialSlots.A.secretPath)).toBe(false);
    expect(existsSync(fixture.config.credentialSlots.B.secretPath)).toBe(false);
    const auditsAfter = (await listServerAuditEvents(fixture.dataRoot, CORE_CALLER)).filter(
      (e) => e.action === 'nanohost.transport.decommission'
    );
    expect(auditsAfter).toHaveLength(1);
    expect(auditsAfter[0]?.summary).toContain('newly revoked 2 transport tokens');
  });

  it('finishes after slot A is cleared and slot B cleanup fails, with exact count and one Audit event', async () => {
    const fixture = createSignoutFixture();
    await enrollTwoSlots(fixture);
    const ops = fixture.makeOps();

    chmodSync(fixture.slotBDir, 0o500);
    try {
      await expect(
        ops['nanohost.decommission']({ hostId: fixture.identityId }, fixture.context)
      ).rejects.toThrow();
      expect(existsSync(fixture.config.credentialSlots.A.secretPath)).toBe(false);
      expect(existsSync(fixture.config.credentialSlots.B.secretPath)).toBe(true);
      const auditsMid = (await listServerAuditEvents(fixture.dataRoot, CORE_CALLER)).filter(
        (e) => e.action === 'nanohost.transport.decommission'
      );
      expect(auditsMid).toHaveLength(0);
    } finally {
      chmodSync(fixture.slotBDir, 0o700);
    }

    const finished = await ops['nanohost.decommission'](
      { hostId: fixture.identityId },
      fixture.context
    );
    expect(finished).toEqual({
      identityId: fixture.identityId,
      revokedTokenCount: 2,
      status: 'decommissioned',
    });
    expect(existsSync(fixture.config.credentialSlots.B.secretPath)).toBe(false);
    const auditsAfter = (await listServerAuditEvents(fixture.dataRoot, CORE_CALLER)).filter(
      (e) => e.action === 'nanohost.transport.decommission'
    );
    expect(auditsAfter).toHaveLength(1);
    expect(auditsAfter[0]?.summary).toContain('newly revoked 2 transport tokens');
  });

  it('finishes after a post-slot-clear Audit write failure, and writes no duplicate on a later repeat', async () => {
    const fixture = createSignoutFixture();
    await enrollTwoSlots(fixture);
    const ops = fixture.makeOps({ failAuditOnce: true });

    await expect(
      ops['nanohost.decommission']({ hostId: fixture.identityId }, fixture.context)
    ).rejects.toThrow('Injected decommission-audit failure after slot clear.');

    expect(existsSync(fixture.config.credentialSlots.A.secretPath)).toBe(false);
    expect(existsSync(fixture.config.credentialSlots.B.secretPath)).toBe(false);
    expect(
      (await listServerAuditEvents(fixture.dataRoot, CORE_CALLER)).filter(
        (e) => e.action === 'nanohost.transport.decommission'
      )
    ).toHaveLength(0);

    const finished = await ops['nanohost.decommission'](
      { hostId: fixture.identityId },
      fixture.context
    );
    expect(finished).toEqual({
      identityId: fixture.identityId,
      revokedTokenCount: 2,
      status: 'decommissioned',
    });
    const auditsFirst = (await listServerAuditEvents(fixture.dataRoot, CORE_CALLER)).filter(
      (e) => e.action === 'nanohost.transport.decommission'
    );
    expect(auditsFirst).toHaveLength(1);
    expect(auditsFirst[0]?.summary).toContain('newly revoked 2 transport tokens');

    const repeated = await ops['nanohost.decommission'](
      { hostId: fixture.identityId },
      fixture.context
    );
    expect(repeated).toEqual(finished);
    const auditsSecond = (await listServerAuditEvents(fixture.dataRoot, CORE_CALLER)).filter(
      (e) => e.action === 'nanohost.transport.decommission'
    );
    expect(auditsSecond).toHaveLength(1);
    expect(auditsSecond[0]?.id).toBe(auditsFirst[0]?.id);
  });

  it('writes no duplicate Audit event when repeating a sign-out that previously wrote a random-ID Audit event', async () => {
    const fixture = createSignoutFixture();
    await enrollTwoSlots(fixture);
    const ops = fixture.makeOps({ failAuditOnce: true });
    await expect(
      ops['nanohost.decommission']({ hostId: fixture.identityId }, fixture.context)
    ).rejects.toThrow('Injected decommission-audit failure after slot clear.');

    const identity = await getNanoHostTransportIdentityOffMain(
      fixture.dataRoot,
      fixture.identityId,
      fixture.deploymentId
    );
    expect(identity?.decommissionedAt).toBeTruthy();

    const legacyEvent = await recordServerAuditEvent(fixture.dataRoot, {
      action: 'nanohost.transport.decommission',
      actor: { kind: 'user', id: fixture.adminUserId },
      category: 'system',
      outcome: 'succeeded',
      severity: 'info',
      resource: `nanohost-transport-identity:${fixture.identityId}`,
      summary: `NanoHost ${fixture.identityId} decommissioned before deterministic audit ids.`,
      now: new Date(Math.max(Date.now(), Date.parse(identity!.decommissionedAt!))),
    });

    const repeated = await ops['nanohost.decommission'](
      { hostId: fixture.identityId },
      fixture.context
    );
    expect(repeated).toEqual({
      identityId: fixture.identityId,
      revokedTokenCount: 2,
      status: 'decommissioned',
    });

    const audits = (await listServerAuditEvents(fixture.dataRoot, CORE_CALLER)).filter(
      (e) => e.action === 'nanohost.transport.decommission'
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.id).toBe(legacyEvent.id);
  });

  it.each([
    { order: 'the later sign-out first', firstWriter: 'later' },
    { order: 'the earlier sign-out first', firstWriter: 'earlier' },
  ])(
    'keeps one Audit event for each of two sign-outs when Core writes $order',
    async ({ firstWriter }) => {
      const fixture = createSignoutFixture();
      const startSignout = () => {
        const reached = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        const ops = fixture.makeOps({
          beforeAudit: async () => {
            reached.resolve();
            await released.promise;
          },
        });
        const done = ops['nanohost.decommission']({ hostId: fixture.identityId }, fixture.context);
        const finish = async () => {
          released.resolve();
          await done;
        };
        return { waitsForAudit: Promise.race([reached.promise, done]), finish };
      };

      await enrollTwoSlots(fixture);
      const earlier = startSignout();
      await earlier.waitsForAudit;
      await enrollTwoSlots(fixture);
      const later = startSignout();
      await later.waitsForAudit;
      for (const signout of firstWriter === 'later' ? [later, earlier] : [earlier, later])
        await signout.finish();

      const signouts = async () =>
        (await listServerAuditEvents(fixture.dataRoot, CORE_CALLER)).filter(
          (event) => event.action === 'nanohost.transport.decommission'
        );
      expect(new Set((await signouts()).map((event) => event.id)).size).toBe(2);

      await fixture
        .makeOps()
        ['nanohost.decommission']({ hostId: fixture.identityId }, fixture.context);
      expect(await signouts()).toHaveLength(2);
    }
  );
});
