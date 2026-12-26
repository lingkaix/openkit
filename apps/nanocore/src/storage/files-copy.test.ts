import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { recordEvidenceBundleInTx } from '../files/evidence-bundle-records.js';
import { filesCopy } from '../files/files-copy.js';
import { recordWorkspaceCaptureRecovery } from '../files/workspace-reconciliation-records.js';
import type { RawWorkspaceCapture } from '../files/workspace-snapshot-chain.js';
import { controlStoreFor } from './control-store.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { WorkspaceCopy } from './workspace-copy.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

const digest = (text: string | Buffer) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** A Workspace with the changes of a Worker that Core collected and did not accept yet. */
function collected() {
  const root = mkdtempSync(join(tmpdir(), 'nanocore-files-copy-'));
  const sqlite = new Database(':memory:');
  cleanup.push(() => {
    sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyNativeScopeMigrations(sqlite, 'workspace');
  sqlite.pragma('foreign_keys = OFF');
  const workspaceId = allocateEntityId('ws');
  const packageSnapshotId = 'aeps_collected';
  const anchor = {
    attemptId: 'attempt-1',
    workspaceId,
    threadId: allocateEntityId('th'),
    turnId: allocateEntityId('tu'),
    launchId: allocateEntityId('launch'),
    packageSnapshotId,
    backendKind: 'nanohost',
    backendSessionId: allocateEntityId('sbxi'),
    sandboxBindingRef: 'binding-1',
    state: 'materialized',
  } as Parameters<typeof recordWorkspaceCaptureRecovery>[2];
  const candidate = Buffer.from('what the Worker changed');
  const pair = { tree: 'a'.repeat(40), manifest: 'b'.repeat(40) };
  const source = {
    identity: {
      workspaceId,
      storageRef: allocateEntityId('wst'),
      scopeDigest: digest(JSON.stringify({ workspaceId })),
      workSlot: 'main',
      attachmentGeneration: 1,
      sandboxId: anchor.backendSessionId,
      collectionId: `turn-end-${digest(packageSnapshotId).slice('sha256:'.length)}`,
      launchId: anchor.launchId,
      threadId: anchor.threadId,
      turnId: anchor.turnId,
      packageSnapshotId,
    },
    result: {
      outcome: 'candidate',
      sha256: digest(candidate),
      byteLength: candidate.length,
      head: pair,
      previousHead: pair,
      acceptedBase: pair,
      unstable: false,
      collectedAt: '2026-12-22T10:00:00.000Z',
    },
    candidate,
  } as unknown as RawWorkspaceCapture;
  const directory = `evidence/backend/workspace-capture/${source.identity.collectionId}`;
  mkdirSync(join(root, directory), { recursive: true });
  const { candidate: _bytes, ...description } = source;
  writeFileSync(join(root, directory, 'complete'), candidate);
  writeFileSync(
    join(root, directory, 'collection.json'),
    JSON.stringify(writeRetainedV1(description))
  );
  const store = controlStoreFor(sqlite);
  store.write((tx) => {
    recordWorkspaceCaptureRecovery(
      tx,
      workspaceId,
      anchor,
      source.identity,
      source,
      undefined,
      (bundle) => recordEvidenceBundleInTx(tx, bundle)
    );
  });
  const files = new Set([`${directory}/complete`, `${directory}/collection.json`]);
  const verify = () =>
    Promise.all(
      filesCopy.map((records) =>
        records.verify(
          new WorkspaceCopy(workspaceId, root, files, {
            get: <T>(sql: string, ...params: unknown[]) =>
              sqlite.prepare(sql).get(...params) as T | undefined,
            all: <T>(sql: string, ...params: unknown[]) =>
              sqlite.prepare(sql).all(...params) as T[],
          })
        )
      )
    );
  return { sqlite, verify };
}

it('reads collected changes only when their record names the evidence that holds them', async () => {
  // A-STO-30, A-STO-95
  const { sqlite, verify } = collected();
  await verify();

  const record = 'workspace_reconciliation_records';
  const { payload } = sqlite.prepare(`SELECT payload_json AS payload FROM ${record}`).get() as {
    readonly payload: string;
  };
  const write = sqlite.prepare(`UPDATE ${record} SET payload_json = ?`);
  for (const [found, changed] of [
    ['"evb_capture_turn-end-', '"evb_capture_turn-enb-'],
    [/"evidenceBundleIds":\["[^"]+"\]/, '"evidenceBundleIds":[]'],
    [/"candidateDigest":"[^"]+"/, `"candidateDigest":"${digest('something else')}"`],
  ] as const) {
    const damaged = payload.replace(found, changed);
    expect(damaged).not.toBe(payload);
    write.run(damaged);
    await expect(verify(), changed).rejects.toThrow();
  }
  write.run(payload);
  await verify();

  sqlite.exec('DELETE FROM evidence_bundles');
  await expect(verify()).rejects.toThrow();
});
