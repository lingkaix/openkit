// openkit-test-platform: posix
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FsStore } from '../lib/store.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { archiveTestWorkspaceForOfflineMove } from '../test-support/archived-workspace.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { type CoreDb, openCoreDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { readWorkspaceLifecycle, readWorkspaceRestoreInventory } from './workspace-lifecycle.js';
import { runWorkspaceRecoveryCli } from './workspace-recovery-cli.js';

// Retained target MOVE admission intent, corruption-closed (Contract Evolution: unknown or
// effect-bearing change fails closed at the retention boundary and before publication).
// The retention is the inventory-based admission record written by the real offline MOVE flow:
// Archived source -> capture prepared -> finish sealed -> move-in imported.
let root: string;
let core: CoreDb;
const requestId = randomUUID();
let target: string;
let workspaceId: string;
let releaseIdentityPath: string;
let originalRow: { request_key: string; response_json: string };
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'recovery-intent-'));
  const source = join(root, 'source');
  await createDemoStore({ dataRoot: source });
  const sourceCore = openCoreDb(source);
  const owner = ensureLocalUser(sourceCore);
  recordWorkspaceOwnerMembership({
    coreDb: sourceCore,
    workspaceId: DEMO_WORKSPACE_ID,
    ownerUserId: owner,
  });
  // Stopped capture inspects existing NanoHost history; initialize the empty owner before stopping.
  await openAdmittedTestNanoHost(sourceCore);
  // Offline MOVE capture requires the source archived through the real W4 owner:
  // capture purpose move refuses unless the stopped lifecycle state is archived.
  await archiveTestWorkspaceForOfflineMove({
    coreDb: sourceCore,
    store: new FsStore({ dataRoot: source }),
    workspaceId: DEMO_WORKSPACE_ID,
    ownerId: owner,
  });
  await shutdownControlStoreWorkerClient();
  sourceCore.sqlite.close();
  releaseIdentityPath = join(root, 'release.json');
  writeFileSync(
    releaseIdentityPath,
    JSON.stringify({ releaseTag: 'v0.1.0-rc.11', sourceCommit: '1'.repeat(40) })
  );
  workspaceId = DEMO_WORKSPACE_ID;
  const bundle = join(root, 'bundle');
  const backupId = allocateEntityId('wsbak');
  const capture = await runWorkspaceRecoveryCli(
    [
      'capture',
      '--source-data-root',
      source,
      '--workspace-id',
      workspaceId,
      '--expected-source-deployment-id',
      readDataRootLayoutMarker(source).deploymentId,
      '--backup-id',
      backupId,
      '--bundle-root',
      bundle,
      '--purpose',
      'move',
    ],
    () => {},
    { releaseIdentityPath }
  );
  expect(capture.disposition).toBe('prepared');
  target = join(root, 'target');
  core = openCoreDb(target);
  applyMigrations(core);
  const targetOwner = ensureLocalUser(core);
  core.sqlite.close();
  // The current offline MOVE protocol seals the prepared bundle at the source through finish
  // with the target operator key before move-in admits it.
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const secretPath = join(root, 'target-private.pem');
  const keyPath = join(root, 'target-public.pem');
  writeFileSync(secretPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  writeFileSync(keyPath, publicKey.export({ format: 'pem', type: 'spki' }));
  const finishResult = await runWorkspaceRecoveryCli(
    [
      'finish',
      '--data-root',
      source,
      '--workspace-id',
      workspaceId,
      '--backup-id',
      backupId,
      '--target-deployment-id',
      readDataRootLayoutMarker(target).deploymentId,
      '--target-request-id',
      requestId,
      '--target-public-key',
      keyPath,
    ],
    () => {},
    { releaseIdentityPath }
  );
  expect(finishResult.disposition).toBe('sealed');
  // Interrupt the admission after its inventory commit: the reply is lost, the import does
  // not complete, and the genuine inventory retention stays in lifecycle restoring — the
  // admission state every corruption below must close (workspace-restore.test.ts crash pattern).
  const client = getControlStoreWorkerClient();
  const write = client.write.bind(client);
  let commitObserved = false;
  // Interrupt exactly where a crash before the publish commit leaves the admission: the
  // verified candidate is placed, the inventory is retained, the lifecycle is restoring, and
  // the publish write never lands. From the operation the commit outcome is unknown — the
  // exact state a host crash here is indistinguishable from.
  const spy = vi
    .spyOn(client, 'write')
    .mockImplementation(async (...args: Parameters<typeof write>) => {
      const armed =
        args[1].some(
          (statement) =>
            typeof statement.sql === 'string' &&
            statement.sql.includes('DELETE FROM idempotency_requests')
        ) && JSON.stringify(args[1]).includes(requestId);
      if (armed) {
        commitObserved = true;
        throw Object.assign(new Error('Fixture crashed before the admission publish commit'), {
          commit: 'unknown',
        });
      }
      return write(...args);
    });
  try {
    await expect(
      runWorkspaceRecoveryCli(
        [
          'move-in',
          '--data-root',
          target,
          '--bundle-root',
          bundle,
          '--request-id',
          requestId,
          '--target-owner-id',
          targetOwner,
          '--member-map',
          `${owner}=${targetOwner}`,
          '--receipt-signing-key',
          secretPath,
        ],
        () => {},
        { releaseIdentityPath }
      )
    ).rejects.toThrow();
  } finally {
    spy.mockRestore();
  }
  expect(commitObserved).toBe(true);
  await shutdownControlStoreWorkerClient();
  core = openCoreDb(target);
  const lifecycle = readWorkspaceLifecycle(core.sqlite, workspaceId);
  expect(lifecycle).toMatchObject({ state: 'restoring' });
  const row = core.sqlite
    .prepare(
      `SELECT request_key, response_json FROM idempotency_requests
       WHERE response_kind = 'storage-receipt' AND json_extract(response_json, '$.requestId') = ?`
    )
    .get(requestId) as { request_key: string; response_json: string } | undefined;
  if (!row) throw new Error('The interrupted move-in did not retain the admission inventory.');
  const inventory = readWorkspaceRestoreInventory({ coreDb: core, workspaceId });
  if (!inventory) throw new Error('The retained admission inventory is unreadable.');
  originalRow = structuredClone(row);
}, 120_000);

afterEach(() => {
  // Restore the exact original retained bytes after each corruption.
  core.sqlite
    .prepare('UPDATE idempotency_requests SET response_json = ? WHERE request_key = ?')
    .run(originalRow.response_json, originalRow.request_key);
});
afterAll(async () => {
  core?.sqlite.close();
  await shutdownControlStoreWorkerClient();
  if (root) rmSync(root, { recursive: true, force: true });
});

/** Rewrites the retained inventory through the same mutation helper for every corruption class. */
function corruptInventory(mutate: (inventory: Record<string, unknown>) => void): void {
  const inventory = JSON.parse(originalRow.response_json) as Record<string, unknown>;
  mutate(inventory);
  core.sqlite
    .prepare('UPDATE idempotency_requests SET response_json = ? WHERE request_key = ?')
    .run(JSON.stringify(inventory), originalRow.request_key);
}
function readInventory() {
  return readWorkspaceRestoreInventory({ coreDb: core, workspaceId });
}
async function finishAdmission() {
  return runWorkspaceRecoveryCli(
    ['finish', '--data-root', target, '--workspace-id', workspaceId, '--request-id', requestId],
    () => {},
    { releaseIdentityPath }
  );
}
/** The owner's bounded refusal must precede recovery use of the retained authority. */
async function refusesFinish(): Promise<void> {
  await expect(finishAdmission()).rejects.toMatchObject({
    code: 'recovery-required',
  });
  // The admission must stay exactly restoring: nothing published, nothing reaped.
  expect(readWorkspaceLifecycle(core.sqlite, workspaceId)).toMatchObject({ state: 'restoring' });
}

describe('retained recovery admission intent', () => {
  it('reads the exact original admission inventory after a genuine imported MOVE', () => {
    const inventory = readInventory();
    // The retained admission carries no candidate yet: the candidate is proved and attached
    // during finish. Every stored field reads back exactly.
    expect(inventory).toEqual(JSON.parse(originalRow.response_json));
    expect(inventory!.workspaceId).toBe(workspaceId);
    expect(inventory!.requestId).toBe(requestId);
  });

  it.each([
    [
      'unknown effect-bearing field',
      (inv: Record<string, unknown>) => {
        inv.grantUnmappedAudiences = true;
      },
    ],
    [
      'missing request identity',
      (inv: Record<string, unknown>) => {
        delete inv.requestId;
      },
    ],
    [
      'malformed request identity',
      (inv: Record<string, unknown>) => {
        inv.requestId = 'not-a-request-id';
      },
    ],
    [
      'wrong owning workspace',
      (inv: Record<string, unknown>) => {
        inv.workspaceId = allocateEntityId('ws');
      },
    ],
    [
      'generation contradicting predecessor',
      (inv: Record<string, unknown>) => {
        inv.generation = 7;
      },
    ],
  ])('refuses retained %s before admission use', (_name, mutate) => {
    corruptInventory(mutate);
    expect(() => readInventory()).toThrow();
  });

  it('refuses finish when the admission deadline has passed', async () => {
    corruptInventory((inv) => {
      inv.deadline = Date.now() - 1;
    });
    await refusesFinish();
  });

  it('refuses finish when the lifecycle generation no longer matches the admission', async () => {
    corruptInventory((inv) => {
      inv.predecessor = 3;
    });
    // Either the retention boundary or the admission owner must refuse before publication.
    let refused = false;
    try {
      readInventory();
    } catch {
      refused = true;
    }
    if (!refused) await refusesFinish();
    else expect(readInventory).toThrow();
  });

  it('keeps the original admission usable after every corruption is restored', () => {
    expect(() => readInventory()).not.toThrow();
    expect(readInventory()!.requestId).toBe(requestId);
  });
  // Anti-vacuity anchor, kept last: the uncorrupted admission publishes through finish, so
  // every refusal above proves its deciding corruption rather than a dead finish path.
  // This consumes the retained admission; no test may follow it in this suite.
  it('publishes the uncorrupted admission through finish (consumes the retention)', async () => {
    const result = await finishAdmission();
    // finish publishes the admission's exact proved candidate: the report is the move-in
    // import carried by the retained inventory, selected under the finish command.
    expect(result).toMatchObject({ command: 'finish', disposition: 'imported' });
    expect(readWorkspaceLifecycle(core.sqlite, workspaceId)).toMatchObject({ state: 'active' });
  });
});
