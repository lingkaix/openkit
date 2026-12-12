import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createVaultGrant, getVaultGrant, revokeVaultGrant } from '../vault/vault-grants.js';
import {
  createVaultReference,
  getVaultReference,
  revokeVaultReference,
} from '../vault/vault-references.js';
import { createVaultInjectionPlan, getVaultInjectionPlan } from '../vault-injection-plans.js';
import {
  createVaultInjectionReceipt,
  getVaultInjectionReceipt,
} from '../vault-injection-receipts.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { type CoreDb, openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';
import { provisionVaultWorkspace } from './test-support/vault-retained-fixtures.js';

const crash = vi.hoisted(() => ({ gate: new SharedArrayBuffer(8) }));

// Fault injection at the store crossing: the real Worker runs unchanged until the first Core
// statement after the Workspace grant commit. Mode 1 exits the thread as a crashed process would;
// mode 2 fails that Core statement, as a disk or I/O error would.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const require = createRequire(import.meta.url);
        const prelude = `
          const {workerData} = require('node:worker_threads');
          const Database = require(workerData.databaseModule);
          const prepare = Database.prototype.prepare;
          const gate = workerData.crashGate;
          Database.prototype.prepare = function(sql) {
            const mode = Atomics.exchange(gate, 0, 0);
            if (mode !== 0 &&
                !/^UPDATE vault_injection_plans SET status = 'revoked' WHERE grant_id =/.test(sql))
              Atomics.compareExchange(gate, 0, 0, mode);
            else if (mode !== 0) {
              Atomics.add(gate, 1, 1);
              if (mode === 1) process.exit(70);
              throw new Error('Injected Core failure after the Workspace grant commit.');
            }
            return prepare.call(this, sql);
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
            crashGate: new Int32Array(crash.gate),
          },
        });
      }
    },
  };
});

const workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201';
const referenceId = 'vault_00000000-0000-7f73-bffa-d96a61ee4d70';
const grantId = 'grant_00000000-0000-7502-bb07-4104daba6c66';
const planId = 'plan_github_file';
const receiptId = 'receipt_github_file';

/** Owner-produced authority: a Server reference, a Workspace grant, and Core plan and receipt. */
async function seed(coreDb: CoreDb): Promise<void> {
  await createVaultReference(coreDb, {
    backendKind: 'encrypted-file',
    displayName: 'GitHub token',
    ownerScope: 'server',
    referenceId,
    secretKind: 'repository-token',
  });
  await createVaultGrant(coreDb, {
    allowedInjectionPaths: ['runtime-file'],
    grantId,
    lifetime: 'turn',
    ownerScope: 'workspace',
    vaultReferenceId: referenceId,
    workspaceId,
  });
  await createVaultInjectionPlan(coreDb, {
    backendCapabilityRequirement: 'encrypted-file:resolve',
    expirationBehavior: 'delete-on-turn-end',
    grantId,
    injectionVisibility: 'runtime-file',
    planId,
    redactionRule: 'path-only',
    revocationBehavior: 'mark-session-stale',
    targetPath: '/openkit/secrets/github-token',
  });
  await createVaultInjectionReceipt(coreDb, {
    agentSessionId: 'session_1',
    backendSummary: `encrypted-file:${referenceId}:v1`,
    grantId,
    injectedAt: '2026-07-05T00:10:00.000Z',
    planId,
    receiptId,
    revocationStatus: 'active',
  });
}

/** Restarts the process-level writer on the same data root, as NanoCore startup does. */
async function restart(coreDb: CoreDb): Promise<CoreDb> {
  await shutdownControlStoreWorkerClient();
  coreDb.sqlite.close();
  return openCoreDb(coreDb.dataRoot);
}

// ENG-E3-E4-1212 and D-P15: atomicity stops at one local database. A crash or Core failure between
// the Workspace grant commit and the Core commit leaves the grant revoked, reports the outcome as
// unknown (an owner did commit), and leaves the Core exposure open until supply repair closes it
// with a recorded receipt outcome.
describe('Vault revocation split commit crash and supply repair', () => {
  const revocations = {
    grant: (db: CoreDb) => revokeVaultGrant(db, { grantId }),
    reference: (db: CoreDb) =>
      revokeVaultReference(db, { now: () => '2026-07-23T00:30:00.000Z', referenceId }),
  };
  it.each([
    ['grant', 'Worker crash', 1],
    ['reference', 'Worker crash', 1],
    ['grant', 'Core statement failure', 2],
    ['reference', 'Core statement failure', 2],
  ] as const)(
    'keeps the committed Workspace grant revoked and closes Core exposure only by repair (%s revocation, %s)',
    async (target, _fault, mode) => {
      const revoke = revocations[target];
      const gate = new Int32Array(crash.gate);
      const root = mkdtempSync(join(tmpdir(), 'openkit-vault-split-'));
      let coreDb = openCoreDb(root);
      try {
        applyMigrations(coreDb);
        provisionVaultWorkspace(coreDb, workspaceId);
        await seed(coreDb);
        const grant = getVaultGrant(coreDb, grantId);
        const plan = getVaultInjectionPlan(coreDb, planId);
        const receipt = getVaultInjectionReceipt(coreDb, receiptId);
        expect(grant, 'Owner-produced setup must start active').toMatchObject({ status: 'active' });
        expect(plan).toMatchObject({ status: 'active' });
        expect(receipt).toMatchObject({ revocationStatus: 'active' });

        Atomics.store(gate, 1, 0);
        Atomics.store(gate, 0, mode);
        const outcome = await revoke(coreDb).then(
          () => 'resolved',
          (error: unknown) => error
        );
        expect(Atomics.load(gate, 1), 'The fault ran at the Core plan statement').toBe(1);
        expect(outcome).toBeInstanceOf(Error);
        expect(outcome).toMatchObject({ name: 'ControlStoreWorkerError' });
        // The Workspace grant commit happened, so not-committed would be a false report.
        expect.soft(outcome, 'Partial commit must be reported as unknown').toMatchObject({
          commit: 'unknown',
        });

        coreDb = await restart(coreDb);
        const revokedGrant = { ...grant, status: 'revoked' };
        expect(getVaultGrant(coreDb, grantId)).toEqual(revokedGrant);
        // Core did not commit, so it must not claim that the exposure ended.
        expect(getVaultInjectionPlan(coreDb, planId)).toEqual(plan);
        expect(getVaultInjectionReceipt(coreDb, receiptId)).toEqual(receipt);
        // Fail closed before repair: the revoked grant authorizes no new supply.
        await expect(
          createVaultInjectionReceipt(coreDb, {
            agentSessionId: 'session_2',
            backendSummary: `encrypted-file:${referenceId}:v1`,
            grantId,
            injectedAt: '2026-07-23T00:35:00.000Z',
            planId,
            receiptId: 'receipt_after_crash',
            revocationStatus: 'active',
          })
        ).rejects.toThrow();
        await expect(
          createVaultInjectionPlan(coreDb, {
            backendCapabilityRequirement: 'encrypted-file:resolve',
            expirationBehavior: 'delete-on-turn-end',
            grantId,
            injectionVisibility: 'runtime-file',
            planId: 'plan_after_crash',
            redactionRule: 'path-only',
            revocationBehavior: 'mark-session-stale',
            targetPath: '/openkit/secrets/github-token-2',
          })
        ).rejects.toThrow();
        expect(getVaultInjectionReceipt(coreDb, 'receipt_after_crash')).toBeNull();
        expect(getVaultInjectionPlan(coreDb, 'plan_after_crash')).toBeNull();
        expect(getVaultGrant(coreDb, grantId)).toEqual(revokedGrant);

        const closed = (db: CoreDb) => {
          expect(getVaultGrant(db, grantId)).toEqual(revokedGrant);
          expect(getVaultInjectionPlan(db, planId)).toEqual({ ...plan, status: 'revoked' });
          expect(getVaultInjectionReceipt(db, receiptId)).toEqual({
            ...receipt,
            revocationStatus: 'stale-session',
          });
        };
        await getControlStoreWorkerClient().vault(coreDb, 'supply-repair', {});
        closed(coreDb);

        coreDb = await restart(coreDb);
        closed(coreDb);
        await getControlStoreWorkerClient().vault(coreDb, 'supply-repair', {});
        closed(coreDb);

        await expect(revoke(coreDb)).resolves.toMatchObject({ status: 'revoked' });
        closed(coreDb);
        expect(getVaultReference(coreDb, referenceId)?.status).toBe(
          target === 'reference' ? 'revoked' : 'active'
        );
      } finally {
        Atomics.store(gate, 0, 0);
        await shutdownControlStoreWorkerClient();
        if (coreDb.sqlite.open) coreDb.sqlite.close();
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});
