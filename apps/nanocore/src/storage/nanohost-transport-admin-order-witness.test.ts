// openkit-test-platform: posix

/**
 * Witness for the NanoHost transport administrator ordering rule in
 * docs/core/nanohost-object-contract.json (transport admission) and docs/core/policy.md:56
 * ("Each management call rechecks current authority, and revocation prevents later
 * application even after an earlier proposal or confirmation"): the administrator check
 * inside a transport Token stage sees every Core write admitted before it.
 *
 * Expected failure before the first run (V-3): the deciding case fails at the
 * no-application assertions because `asTransportAdministrator`
 * (apps/nanocore/src/storage/control-store-worker-client.ts) reads
 * `core.is-deployment-administrator` on the off-FIFO read worker without draining Host 0,
 * so the in-flight revocation admitted underneath the check is missed, the check authorizes,
 * and the Native Token tuple commits even though the revocation was admitted first.
 * `deliverOrRevokeIssuedToken` later masks the surface outcome with its own current-state
 * recheck and compensating revocation, but it cannot un-commit the tuple: the residue row
 * (status 'revoked') is exactly the later application that docs/core/policy.md:56 forbids.
 * The refusal assertion itself is kept because it must hold in both products; the
 * discriminating assertions are the absent tuple and the absent slot.
 *
 * W-12: the fixture follows the real worker/SQLite interception of
 * nanohost-transport-native.test.ts, reduced to the single ordering boundary: a genuine
 * `credential.revoke` Core write held pre-COMMIT inside the real worker while the
 * concurrent `nanohost.token-issue` administrator check runs.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Worker as NativeWorker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { createCredentialOperationImplementations } from '../auth/credential-operations.js';
import type { Actor } from '../auth/identity.js';
import { createNanoHostOperationImplementations } from '../auth/nanohost-operations.js';
import { NANOHOST_TRANSPORT_ADMIN_REFUSAL } from '../auth/nanohost-transport-codecs.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import {
  prepareNanoHostTransportWriter,
  recordNanoHostTransportAudit,
  revokeAdmittedNanoHostInboundCredential,
} from '../auth/nanohost-transport-token-store.js';
import { createOperationEngine } from '../operation-invocation.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { observedWorkerCommand } from '../test-support/control-worker-observation.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, serverStoragePath } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';

const interception = vi.hoisted(() => ({
  workers: [] as NativeWorker[],
  gate: undefined as SharedArrayBuffer | undefined,
}));

// Intercept actual SQLite boundaries inside the real workers, never the product writer.
// The prelude additionally counts administrator-read shaped SELECT prepares while armed,
// so the witness can wait for the off-FIFO check to have actually executed.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      override postMessage(value: unknown, transferList?: readonly object[]): void {
        // Count the admission-ordered transport stage posts on Main: the write post proves the
        // administrator check finished with an authorization, regardless of the frozen worker.
        const command = observedWorkerCommand(value);
        const mutation = command?.mutation as { readonly kind?: string } | undefined;
        if (
          interception.gate &&
          (command?.operation === 'nanohost-transport' ||
            (command?.operation === 'nanohost-owner' && mutation?.kind === 'transport'))
        )
          Atomics.add(new Int32Array(interception.gate), 6, 1);
        super.postMessage(value, transferList as never);
      }
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const require = createRequire(import.meta.url);
        const prelude = `
          const {workerData} = require('node:worker_threads');
          const Database = require(workerData.databaseModule);
          const originalExec = Database.prototype.exec;
          const gate = workerData.gate;
          function hold(point, ordinal) {
            if (Atomics.load(gate, 3) === point && Atomics.load(gate, 4) === ordinal &&
                Atomics.compareExchange(gate, 0, 0, 1) === 0)
              Atomics.wait(gate, 1, 0);
          }
          Database.prototype.exec = function(sql) {
            const ordinal = Atomics.load(gate, 2) + 1;
            if (/^BEGIN(?:\\s|$)/i.test(sql)) hold(3, ordinal);
            if (/^COMMIT$/i.test(sql)) hold(1, ordinal);
            const result = originalExec.call(this, sql);
            if (/^COMMIT$/i.test(sql)) {
              Atomics.add(gate, 2, 1);
              hold(2, ordinal);
            }
            return result;
          };
        `;
        const entry = options?.eval
          ? String(filename)
          : `import(${JSON.stringify(String(filename))});`;
        super(prelude + entry, {
          ...options,
          eval: true,
          workerData: {
            ...options?.workerData,
            databaseModule: require.resolve('better-sqlite3'),
            gate: new Int32Array(interception.gate!),
          },
        });
        interception.workers.push(this);
      }
    },
  };
});

const fixtures: Array<{
  close(): void;
  closeConnections(): Promise<void>;
  joinOperations(): Promise<void>;
  mainWrites(): number;
}> = [];
const identityId = 'integration_nanohost_native';
const administratorId = 'usr_00000000-0000-768a-8658-44c33d82c1f5';
const expiresAt = '2999-01-01T00:00:00.000Z';

function release(gate: Int32Array): void {
  Atomics.store(gate, 1, 1);
  Atomics.notify(gate, 1);
}

afterEach(async () => {
  try {
    if (interception.gate) release(new Int32Array(interception.gate));
    try {
      for (const f of fixtures) await f.joinOperations();
      for (const f of fixtures) await f.closeConnections();
    } finally {
      await shutdownControlStoreWorkerClient();
    }
  } finally {
    for (const worker of interception.workers.splice(0)) await worker.terminate();
    vi.restoreAllMocks();
    const writes: number[] = [];
    for (const f of fixtures.splice(0)) {
      writes.push(f.mainWrites());
      f.close();
    }
    interception.gate = undefined;
    for (const count of writes) expect(count).toBe(0);
  }
});

/** Real Core owner with retained synthetic setup before Main mutation denial. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'nanohost-admin-order-'));
  const db = openCoreDb(root);
  applyMigrations(db);
  const fixtureDeploymentId = readDataRootLayoutMarker(root).deploymentId;
  interception.gate = new SharedArrayBuffer(36);
  const gate = new Int32Array(interception.gate);
  db.sqlite
    .prepare(
      `INSERT INTO users (id, display_name, email, email_verified, image, created_at, updated_at, kind, last_seen_at)
    VALUES (?, 'Native Administrator', ?, false, NULL, ?, ?, 'human', NULL)`
    )
    .run(administratorId, `${administratorId}@example.invalid`, Date.now(), Date.now());
  const admin = createOpenKitAccessTokenRecord(db, {
    ownerUserId: administratorId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt,
  });
  // Provision and admit the NanoHost file before the Main mutation denial below, so fixture
  // setup of its Native rows is never counted as a Main write.
  const storage = await openAdmittedTestNanoHost(db);
  const nativePath = serverStoragePath(root, 'nanohost');
  const raw = new Database(nativePath, { fileMustExist: true });
  raw
    .prepare(
      `INSERT INTO nanohost_integration_identities
     (identity_id, deployment_id, status, created_at) VALUES (?, ?, 'active', ?)`
    )
    .run(identityId, fixtureDeploymentId, new Date('2026-08-08T00:00:00.000Z').toISOString());
  const actor: Actor = {
    kind: 'token',
    userId: administratorId,
    tokenId: admin.tokenId,
    tokenScope: 'server-admin',
    tokenWorkspaceIds: [],
  };
  const authority = createNanoHostTransportSessionAuthority();
  const slots = {
    A: { secretPath: join(root, 'A.token'), companionPath: join(root, 'A.meta') },
    B: { secretPath: join(root, 'B.token'), companionPath: join(root, 'B.meta') },
  };
  const config = {
    identityId,
    deploymentId: fixtureDeploymentId,
    credentialRef: 'nanohost-transport:primary',
    credentialSlots: slots,
    bind: { host: '127.0.0.1', port: 4318 },
    rendezvousUrl: 'http://127.0.0.1',
  };
  const implementations = {
    ...createCredentialOperationImplementations({
      coreDb: db,
      mode: 'server',
      nanoHostSessionAuthority: authority,
      listNanoHostTransportTokens: (signal) => storage.value.owner.listTransportTokens(signal),
      revokeNanoHostTransportToken: (tokenId, context) =>
        revokeAdmittedNanoHostInboundCredential(
          {
            storage,
            sessionAuthority: authority,
            commitRevoke: async ({ actor, expected }) => {
              const result = await storage.value.owner.administerTransport({
                kind: 'revoke',
                tokenId: expected.tokenId,
                actor,
              });
              if (result.kind !== 'record' || !result.record)
                return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
              const record = result.record;
              return {
                state: 'ready',
                value: {
                  record,
                  acknowledgeAudit: () =>
                    recordNanoHostTransportAudit(db, {
                      kind: 'lifecycle-audit',
                      action: 'nanohost.transport.revoke',
                      record,
                      actorUserId: actor.userId,
                    }),
                },
              };
            },
          },
          tokenId,
          context
        ),
    }),
    ...createNanoHostOperationImplementations({
      coreDb: db,
      mode: 'server',
      nanoHostConfig: config,
      sessionAuthority: authority,
      readNanoHostTarget: storage.value.owner.readRuntimeTarget,
      afterNanoHostTransportAcknowledgement: (read, signal) =>
        storage.value.owner.afterNanoHostTransportAcknowledgement(read, signal),
      nanoHostEnrollment: { storage, commitEnroll: storage.value.enrollTransport },
      // As in App: Core decides Audit, the admitted Native owner decides Token stages.
      administratorTransport: {
        storage,
        async submit(input) {
          if (input.kind === 'lifecycle-audit' || input.kind === 'decommission-audit')
            return (await prepareNanoHostTransportWriter(db)).submit(input);
          return 'actor' in input && input.actor
            ? storage.value.owner.administerTransport(input)
            : storage.value.owner.transport(input);
        },
      },
    }),
  };
  const invoke = createOperationEngine(implementations, { coreDb: db, dataRoot: root });
  const pendingOperations = new Set<Promise<void>>();
  function track<T>(operation: Promise<T>): Promise<T> {
    const settled = operation.then(
      () => undefined,
      () => undefined
    );
    pendingOperations.add(settled);
    void settled.then(() => pendingOperations.delete(settled));
    return operation;
  }
  const op = <K extends keyof typeof implementations>(
    id: K,
    value: unknown,
    currentActor: Actor = actor
  ) => track(invoke(id, value, { kind: 'public', actor: currentActor }));
  const originalPrepare = Database.prototype.prepare;
  const originalExec = Database.prototype.exec;
  let mainWrites = 0;
  const deny = (sql: string) => {
    if (
      /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/iu.test(sql) &&
      /\b(?:nanohost_transport_tokens|nanohost_integration_identities|audit_events)\b/iu.test(sql)
    ) {
      mainWrites++;
      throw new Error('NanoHost credential mutation executed on Main.');
    }
  };
  vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
    this: Database.Database,
    sql: string
  ) {
    deny(sql);
    return originalPrepare.call(this, sql);
  });
  vi.spyOn(Database.prototype, 'exec').mockImplementation(function (
    this: Database.Database,
    sql: string
  ) {
    deny(sql);
    return originalExec.call(this, sql);
  });
  fixtures.push({
    mainWrites: () => mainWrites,
    async joinOperations() {
      while (pendingOperations.size > 0) await Promise.all([...pendingOperations]);
    },
    async closeConnections() {
      await authority.closeAllPhysicalConnections();
    },
    close() {
      raw.close();
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    },
  });
  return {
    db,
    gate,
    admin,
    op,
    track,
    commits: () => Atomics.load(gate, 2),
    nativeDb: { sqlite: raw },
    root,
    slots,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Arms the real worker to hold inside the next COMMIT before it executes. */
function arm(f: Fixture, ordinal = f.commits() + 1): void {
  Atomics.store(f.gate, 0, 0);
  Atomics.store(f.gate, 1, 0);
  Atomics.store(f.gate, 3, 1);
  Atomics.store(f.gate, 4, ordinal);
}

async function waitHeld(f: Fixture): Promise<void> {
  for (let spins = 0; spins < 20_000; spins++) {
    if (Atomics.load(f.gate, 0) === 1) return;
    await nextTurn();
  }
  throw new Error('The armed worker hold never fired.');
}

/** Waits for the transport stage post that proves the check authorized, or the window closes. */
async function waitTransportStagePost(f: Fixture, maxMs: number): Promise<boolean> {
  Atomics.store(f.gate, 6, 0);
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (Atomics.load(f.gate, 6) > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return false;
}

describe('NanoHost transport administrator ordering witness', () => {
  it('refuses the Token issue when an administrator revocation is admitted while the ' +
    'administrator check waits on Host 0', { timeout: 60_000 }, async () => {
    const f = await fixture();
    // Hold the revocation mutation pre-COMMIT inside the real Core worker: the write is
    // submitted and in-flight on Host 0, ahead of anything the issue pipeline later needs.
    arm(f);
    const revoking = f.op('credential.revoke', { kind: 'access-token', id: f.admin.tokenId }).then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error })
    );
    f.track(revoking);
    await waitHeld(f);
    // The issue starts only now: its administrator check is submitted after the revocation
    // write was admitted into the Host 0 pipeline ahead of it.
    const issuing = f.op('nanohost.token-issue', { targetSlot: 'A', expiresAt }).then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error })
    );
    f.track(issuing);
    // The wait ends when the transport stage post proves the administrator check finished
    // with an authorization while the revocation was still uncommitted. On the corrected
    // product the check first drains the admitted revocation, no post arrives, the bounded
    // window closes instead, and the case passes through the same deciding assertion below.
    const sawPost = await waitTransportStagePost(f, 3_000);
    release(f.gate);
    const revoked = await revoking;
    expect(revoked).toMatchObject({ ok: true });
    const issued = await issuing;
    // Deciding assertions: the surface refusal must hold, and no application of the
    // revoked authority may remain committed — no Native Token tuple, no slot secret.
    expect(issued).toMatchObject({
      ok: false,
      error: expect.objectContaining({
        message: NANOHOST_TRANSPORT_ADMIN_REFUSAL.message,
      }),
    });
    expect(
      f.nativeDb.sqlite.prepare('SELECT token_id, status FROM nanohost_transport_tokens').all()
    ).toEqual([]);
    expect(existsSync(f.slots.A.secretPath)).toBe(false);
    expect(existsSync(f.slots.B.secretPath)).toBe(false);
  });

  it('accepts the same Token issue with no concurrent administrator write (control)', async () => {
    const f = await fixture();
    const issued = await f.op('nanohost.token-issue', { targetSlot: 'A', expiresAt });
    expect(issued).toMatchObject({
      targetSlot: 'A',
      record: expect.objectContaining({ status: 'active' }),
    });
  }, 60_000);
});
