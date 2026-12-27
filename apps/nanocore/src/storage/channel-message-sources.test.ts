// openkit-test-platform: posix
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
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
import { makeVaultHistoryInert } from '../vault/vault-portable.js';
import { sealDataRootBackup, verifyDataRootBackup } from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { prepareDatabases } from './boot-preparation.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { applyMigrations, applyScopedMigrations, snapshotSqliteToPortableCopy } from './migrate.js';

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
  } finally {
    core.sqlite.close();
  }
  const ws = openWorkspaceDb(dataRoot, workspaceId, { generation: 1 });
  try {
    applyScopedMigrations(ws);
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

    // 3. Whole-deployment Data Root backup excludes pending text and seals/verifies cleanly.
    const backupId = allocateEntityId('drb');
    const backupRoot = join(`${dataRoot}.backups`, backupId);
    const captured = await captureDataRoot({
      dataRoot,
      backupRoot,
      earlier: null,
      isHeld: true,
    });
    const { checkedFiles } = await sealDataRootBackup({
      backupRoot,
      backupId,
      startedAt: new Date().toISOString(),
      captured,
    });
    expect((await verifyDataRootBackup(backupRoot)).checkedFiles).toEqual(checkedFiles);
    const backedUpWsPath = join(
      backupRoot,
      'workspaces',
      workspaceId,
      'db',
      `ws_${workspaceId}.gen_1.sqlite`
    );
    const db3 = new Database(backedUpWsPath, { readonly: true });
    try {
      expect(db3.prepare('SELECT COUNT(*) AS count FROM channel_message_sources').get()).toEqual({
        count: 0,
      });
    } finally {
      db3.close();
    }
    expect((await readFile(backedUpWsPath)).includes(Buffer.from(pendingMarker))).toBe(false);
  });
});
