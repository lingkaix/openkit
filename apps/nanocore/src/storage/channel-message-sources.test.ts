// openkit-test-platform: posix

import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { measureCanonicalFileAsync } from '@openkit/storage';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deleteChannelMessageSources,
  deleteChannelMessageSourcesForPair,
  pruneChannelMessageSources,
  readChannelMessageSources,
  stageChannelMessageSource,
} from '../composition/channel-message-sources.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { makeVaultHistoryInert } from '../vault/vault-portable.js';
import {
  DATA_ROOT_BACKUP_MANIFEST_FILE,
  sealDataRootBackup,
  verifyDataRootBackup,
} from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { restoreDataRootBackup } from '../workspace/data-root-restore.js';
import { prepareDatabases } from './boot-preparation.js';
import { controlStoreFor } from './control-store.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { WorkerTaskError } from './file-worker-error.js';
import { workspaceGenerationPath } from './fs-layout.js';
import {
  applyMigrations,
  applyScopedMigrations,
  snapshotSqliteToPortableCopy,
  withStoppedSqliteInspection,
} from './migrate.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await shutdownCoreStorageClient(join(root, 'data'), { drain: true }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

const digestOf = (text: string) => `sha256:${sha256Hex(text)}`;
const sourceIdOf = (label: string) => `sha256:${sha256CanonicalJson({ label })}`;

async function seededWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'channel-msg-sources-'));
  roots.push(root);
  const dataRoot = join(root, 'data');
  await prepareDatabases(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const core = openCoreDb(dataRoot);
  const workspaceId = allocateEntityId('ws');
  const ownerId = allocateEntityId('usr');
  const now = new Date().toISOString();
  try {
    applyMigrations(core);
    core.sqlite
      .prepare(
        `INSERT INTO users (id, display_name, email, email_verified, image, created_at, updated_at, kind, last_seen_at, status, disabled_at)
         VALUES (?, 'Member', 'member@example.invalid', 1, NULL, ?, ?, 'human', ?, 'active', NULL)`
      )
      .run(ownerId, Date.now(), Date.now(), now);
    core.sqlite
      .prepare(
        `INSERT INTO workspace_registry (
           workspace_id, owner_user_id, status, lifecycle_state, active_db_generation,
           delete_after, revision, created_at, updated_at
         ) VALUES (?, ?, 'active', 'active', 1, 0, 1, ?, ?)`
      )
      .run(workspaceId, ownerId, now, now);
    controlStoreFor(core.sqlite).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'server' })
    );
  } finally {
    core.sqlite.close();
  }
  const ws = openWorkspaceDb(dataRoot, workspaceId);
  try {
    applyScopedMigrations(ws);
    ws.sqlite
      .prepare(
        `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
         VALUES (?, 1, 1, '{"kind":"general"}')`
      )
      .run(workspaceId);
    ws.sqlite
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
         VALUES (?, ?, 'active', ?, 1, ?, ?)`
      )
      .run(workspaceId, ownerId, now, now, now);
    controlStoreFor(ws.sqlite).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId })
    );
  } finally {
    ws.sqlite.close();
  }
  const wsDbPath = workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    1
  );
  return { root, dataRoot, workspaceId, wsDbPath };
}

describe('channel_message_sources storage and backup exclusion (A-STO-30, A-STO-123, A-STO-124)', () => {
  it('stages, verifies exact digest and generation, deletes identical occurrences independently, and prunes stale rows', async () => {
    const { dataRoot, workspaceId } = await seededWorkspace();
    const identicalText = 'Exact identical message payload';
    const contentDigest = digestOf(identicalText);
    const id1 = sourceIdOf('occ-1');
    const id2 = sourceIdOf('occ-2');
    const idOther = sourceIdOf('occ-other');

    await stageChannelMessageSource(dataRoot, {
      workspaceId,
      sourceId: id1,
      channelId: 'ch-1',
      bindingId: 'b-1',
      generation: 1,
      contentDigest,
      bodyText: identicalText,
    });
    await stageChannelMessageSource(dataRoot, {
      workspaceId,
      sourceId: id2,
      channelId: 'ch-1',
      bindingId: 'b-1',
      generation: 1,
      contentDigest,
      bodyText: identicalText,
    });
    await stageChannelMessageSource(dataRoot, {
      workspaceId,
      sourceId: idOther,
      channelId: 'ch-2',
      bindingId: 'b-2',
      generation: 1,
      contentDigest: digestOf('Other pair'),
      bodyText: 'Other pair',
    });

    // Wrong digest or wrong binding fails verification.
    const badBinding = await readChannelMessageSources(dataRoot, {
      workspaceId,
      channelId: 'ch-1',
      bindingId: 'b-wrong',
      generation: 1,
      items: [{ sourceId: id1, contentDigest }],
    });
    expect(badBinding.items).toEqual([]);
    expect(badBinding.missingOrInvalid).toEqual([id1]);

    const badGen = await readChannelMessageSources(dataRoot, {
      workspaceId,
      channelId: 'ch-1',
      bindingId: 'b-1',
      generation: 2,
      items: [{ sourceId: id1, contentDigest }],
    });
    expect(badGen.items).toEqual([]);
    expect(badGen.missingOrInvalid).toEqual([id1]);

    // Deleting id1 leaves identical id2 intact.
    expect(
      await deleteChannelMessageSources(dataRoot, {
        workspaceId,
        channelId: 'ch-1',
        bindingId: 'b-1',
        sourceIds: [id1],
      })
    ).toBe(1);
    const readBoth = await readChannelMessageSources(dataRoot, {
      workspaceId,
      channelId: 'ch-1',
      bindingId: 'b-1',
      generation: 1,
      items: [
        { sourceId: id1, contentDigest },
        { sourceId: id2, contentDigest },
      ],
    });
    expect(readBoth.items.map((i) => i.sourceId)).toEqual([id2]);
    expect(readBoth.missingOrInvalid).toEqual([id1]);

    // Closing ch-2 removes only ch-2 rows; prune keeps only listed live source IDs.
    expect(
      await deleteChannelMessageSourcesForPair(dataRoot, { workspaceId, channelId: 'ch-2' })
    ).toBe(1);
    await pruneChannelMessageSources(dataRoot, []);
    const afterPrune = await readChannelMessageSources(dataRoot, {
      workspaceId,
      channelId: 'ch-1',
      bindingId: 'b-1',
      generation: 1,
      items: [{ sourceId: id2, contentDigest }],
    });
    expect(afterPrune.items).toEqual([]);
    expect(afterPrune.missingOrInvalid).toEqual([id2]);
  });

  it('prunes only the unlisted occurrence of identical pending Channel text', async () => {
    const { dataRoot, workspaceId } = await seededWorkspace();
    const pair = { workspaceId, channelId: 'ch-1', bindingId: 'b-1', generation: 1 };
    const bodyText = 'Identical pending Channel text';
    const contentDigest = digestOf(bodyText);
    const listed = { sourceId: sourceIdOf('listed'), contentDigest };
    const unlisted = { sourceId: sourceIdOf('unlisted'), contentDigest };
    const request = { ...pair, items: [listed, unlisted] };
    for (const item of request.items) {
      await stageChannelMessageSource(dataRoot, { ...pair, ...item, bodyText });
    }
    expect((await readChannelMessageSources(dataRoot, request)).missingOrInvalid).toEqual([]);

    await pruneChannelMessageSources(dataRoot, [listed.sourceId]);
    const result = await readChannelMessageSources(dataRoot, request);
    expect(result.items).toMatchObject([{ sourceId: listed.sourceId, bodyText }]);
    expect(result.missingOrInvalid).toEqual([unlisted.sourceId]);
  });

  it('excludes pending text from Workspace portable copies (with and without Vault scrub) and deployment backups', async () => {
    const { root, dataRoot, workspaceId, wsDbPath } = await seededWorkspace();
    const pendingMarker = 'PENDING_DESKTOP_CHANNEL_TEXT_94827163_MUST_NOT_BACKUP';
    const sourceId = sourceIdOf('backup-pending');

    await stageChannelMessageSource(dataRoot, {
      workspaceId,
      sourceId,
      channelId: 'ch-backup',
      bindingId: 'b-backup',
      generation: 1,
      contentDigest: digestOf(pendingMarker),
      bodyText: pendingMarker,
    });
    await shutdownCoreStorageClient(dataRoot, { drain: true });

    // 1. Workspace backup copy WITHOUT Vault scrub (preserves encrypted Vault values, still scrubs Channel text).
    const copyNoVaultScrub = join(root, 'workspace-keep-vault.sqlite');
    snapshotSqliteToPortableCopy(wsDbPath, copyNoVaultScrub);
    const db1 = new Database(copyNoVaultScrub, { readonly: true });
    try {
      expect(db1.prepare('SELECT COUNT(*) AS count FROM channel_message_sources').get()).toEqual({
        count: 0,
      });
    } finally {
      db1.close();
    }
    expect((await readFile(copyNoVaultScrub)).includes(Buffer.from(pendingMarker))).toBe(false);

    // 2. Workspace export copy WITH Vault scrub.
    const copyWithVaultScrub = join(root, 'workspace-export.sqlite');
    snapshotSqliteToPortableCopy(wsDbPath, copyWithVaultScrub, {
      scrubVault: makeVaultHistoryInert,
    });
    expect((await readFile(copyWithVaultScrub)).includes(Buffer.from(pendingMarker))).toBe(false);

    // 3. Whole-deployment Data Root backup leaves capture free of SQLite scrubbing and removes
    //    pending text once during sealDataRootBackup, sealing and verifying cleanly.
    const backupId = allocateEntityId('drb');
    const backupRoot = join(`${dataRoot}.backups`, backupId);
    const backedUpWsPath = join(
      backupRoot,
      'workspaces',
      workspaceId,
      'db',
      `ws_${workspaceId}.gen_1.sqlite`
    );
    const captured = await captureDataRoot({
      dataRoot,
      backupRoot,
      earlier: null,
      isHeld: true,
    });
    withStoppedSqliteInspection(backedUpWsPath, (dbCaptured) => {
      expect(
        dbCaptured.prepare('SELECT COUNT(*) AS count FROM channel_message_sources').get()
      ).toEqual({ count: 1 });
    });
    const { checkedFiles } = await sealDataRootBackup({
      backupRoot,
      backupId,
      startedAt: new Date().toISOString(),
      captured,
    });
    expect((await verifyDataRootBackup(backupRoot)).checkedFiles).toEqual(checkedFiles);
    withStoppedSqliteInspection(backedUpWsPath, (db3) => {
      expect(db3.prepare('SELECT COUNT(*) AS count FROM channel_message_sources').get()).toEqual({
        count: 0,
      });
    });
    expect((await readFile(backedUpWsPath)).includes(Buffer.from(pendingMarker))).toBe(false);
  });

  it('reports a damaged Workspace database as recovery_required during sealing without hiding it in capture', async () => {
    const { dataRoot, workspaceId, wsDbPath } = await seededWorkspace();
    const healthyWorkspaceId = allocateEntityId('ws');
    const now = new Date().toISOString();
    const core = openCoreDb(dataRoot);
    try {
      const ownerRow = core.sqlite.prepare('SELECT id FROM users LIMIT 1').get() as {
        readonly id: string;
      };
      core.sqlite
        .prepare(
          `INSERT INTO workspace_registry (
             workspace_id, owner_user_id, status, lifecycle_state, active_db_generation,
             delete_after, revision, created_at, updated_at
           ) VALUES (?, ?, 'active', 'active', 1, 0, 1, ?, ?)`
        )
        .run(healthyWorkspaceId, ownerRow.id, now, now);
    } finally {
      core.sqlite.close();
    }
    const healthyWs = openWorkspaceDb(dataRoot, healthyWorkspaceId);
    try {
      applyScopedMigrations(healthyWs);
    } finally {
      healthyWs.sqlite.close();
    }
    await stageChannelMessageSource(dataRoot, {
      workspaceId: healthyWorkspaceId,
      sourceId: sourceIdOf('healthy-sibling'),
      channelId: 'ch-sibling',
      bindingId: 'b-sibling',
      generation: 1,
      contentDigest: digestOf('sibling pending text'),
      bodyText: 'sibling pending text',
    });
    await shutdownCoreStorageClient(dataRoot, { drain: true });

    const original = await readFile(wsDbPath);
    await writeFile(wsDbPath, Buffer.from(original).fill(0xa5, 0, 4096));

    const backupId = allocateEntityId('drb');
    const backupRoot = join(`${dataRoot}.backups`, backupId);
    const captured = await captureDataRoot({
      dataRoot,
      backupRoot,
      earlier: null,
      isHeld: true,
    });
    const failure = await sealDataRootBackup({
      backupRoot,
      backupId,
      startedAt: new Date().toISOString(),
      captured,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WorkerTaskError);
    expect((failure as WorkerTaskError).code).toBe('recovery_required');
    expect((failure as WorkerTaskError).message).toContain(workspaceId);
  });

  it('clears pending Channel text from a cold or foreign Data Root copy during whole-deployment restore', async () => {
    const { root, dataRoot, workspaceId, wsDbPath } = await seededWorkspace();
    const pendingMarker = 'COLD_COPY_PENDING_CHANNEL_TEXT_MUST_CLEAR_ON_RESTORE';
    await stageChannelMessageSource(dataRoot, {
      workspaceId,
      sourceId: sourceIdOf('cold-copy-pending'),
      channelId: 'ch-cold',
      bindingId: 'b-cold',
      generation: 1,
      contentDigest: digestOf(pendingMarker),
      bodyText: pendingMarker,
    });
    await shutdownCoreStorageClient(dataRoot, { drain: true });

    const backupId = allocateEntityId('drb');
    const backupRoot = join(`${dataRoot}.backups`, backupId);
    const captured = await captureDataRoot({
      dataRoot,
      backupRoot,
      earlier: null,
      isHeld: true,
    });
    await sealDataRootBackup({
      backupRoot,
      backupId,
      startedAt: new Date().toISOString(),
      captured,
    });

    // Replace the sealed Workspace DB in the backup with the live unscrubbed file and update its
    // manifest entry to represent a cold or foreign copy made without hot-backup scrubbing.
    const wsRelPath = `workspaces/${workspaceId}/db/ws_${workspaceId}.gen_1.sqlite`;
    const backupWsPath = join(backupRoot, wsRelPath);
    await copyFile(wsDbPath, backupWsPath);
    const measured = await measureCanonicalFileAsync(backupWsPath);
    const manifestPath = join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      contentDigest: string;
      backupMode: string;
      consistency: string;
      contentInventory: Array<{ path: string; bytes: number; digest: string }>;
    };
    manifest.backupMode = 'cold';
    manifest.consistency = 'clean';
    manifest.contentInventory = manifest.contentInventory.map((entry) =>
      entry.path === wsRelPath
        ? { path: entry.path, bytes: measured.byteLength, digest: measured.contentDigest }
        : entry
    );
    manifest.contentDigest = `sha256:${sha256Hex(JSON.stringify(manifest.contentInventory))}`;
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const targetDir = join(root, 'target');
    await mkdir(targetDir, { recursive: true });
    const restoredRoot = join(targetDir, 'restored');
    await restoreDataRootBackup({
      backupRoot,
      dataRoot: restoredRoot,
      replaces: 'none',
    });

    const restoredWsPath = workspaceGenerationPath(
      join(restoredRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    const restoredDb = new Database(restoredWsPath, { readonly: true });
    try {
      expect(
        restoredDb.prepare('SELECT COUNT(*) AS count FROM channel_message_sources').get()
      ).toEqual({ count: 0 });
    } finally {
      restoredDb.close();
    }
  });
});
