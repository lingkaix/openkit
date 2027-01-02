// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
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
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { makeVaultHistoryInert } from '../vault/vault-portable.js';
import {
  DATA_ROOT_BACKUP_MANIFEST_FILE,
  sealDataRootBackup,
  verifyDataRootBackup,
} from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { restoreDataRootBackup } from '../workspace/data-root-restore.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { WorkerTaskError } from './file-worker-error.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { snapshotSqliteToPortableCopy, withStoppedSqliteInspection } from './migrate.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';

const fixtures: WorkspaceFixture[] = [];
const scratchDirs: string[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.close().catch(() => undefined);
    await rm(`${fixture.dataRoot}.backups`, { recursive: true, force: true });
  }
  for (const dir of scratchDirs.splice(0)) {
    await shutdownCoreStorageClient(join(dir, 'target', 'restored'), { drain: true }).catch(
      () => undefined
    );
    await rm(dir, { recursive: true, force: true });
  }
});

const digestOf = (text: string) => `sha256:${sha256Hex(text)}`;
const sourceIdOf = (label: string) => `sha256:${sha256CanonicalJson({ label })}`;

async function seededWorkspace() {
  const ownerId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([ownerId]);
  fixtures.push(fixture);
  const root = await mkdtemp(join(tmpdir(), 'channel-msg-sources-'));
  scratchDirs.push(root);
  const { dataRoot, workspaceId } = fixture;
  const wsDbPath = workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    1
  );
  return { root, dataRoot, ownerId, workspaceId, wsDbPath };
}

describe('channel_message_sources storage and backup exclusion (A-STO-30, A-STO-123, A-STO-124)', () => {
  it('stages, verifies exact digest and generation, deletes identical occurrences independently, and prunes stale rows', async () => {
    const { dataRoot, workspaceId, wsDbPath } = await seededWorkspace();
    const identicalText = 'Exact identical message payload';
    const contentDigest = digestOf(identicalText);
    const id1 = sourceIdOf('occ-1');
    const id2 = sourceIdOf('occ-2');
    const idOther = sourceIdOf('occ-other');
    const idTamperedDigest = sourceIdOf('occ-tampered-digest');
    const idTamperedBody = sourceIdOf('occ-tampered-body');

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
    await stageChannelMessageSource(dataRoot, {
      workspaceId,
      sourceId: idTamperedDigest,
      channelId: 'ch-1',
      bindingId: 'b-1',
      generation: 1,
      contentDigest,
      bodyText: identicalText,
    });
    await stageChannelMessageSource(dataRoot, {
      workspaceId,
      sourceId: idTamperedBody,
      channelId: 'ch-1',
      bindingId: 'b-1',
      generation: 1,
      contentDigest,
      bodyText: identicalText,
    });

    // Wrong digest, wrong binding, or wrong generation fails verification.
    const badDigest = await readChannelMessageSources(dataRoot, {
      workspaceId,
      channelId: 'ch-1',
      bindingId: 'b-1',
      generation: 1,
      items: [{ sourceId: id1, contentDigest: digestOf('Wrong message payload') }],
    });
    expect(badDigest.items).toEqual([]);
    expect(badDigest.missingOrInvalid).toEqual([id1]);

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

    // Tampering either the stored content_digest column or the stored body_text alone fails verification.
    await shutdownCoreStorageClient(dataRoot, { drain: true });
    const tamperDb = new Database(wsDbPath);
    try {
      tamperDb
        .prepare('UPDATE channel_message_sources SET content_digest = ? WHERE source_id = ?')
        .run(digestOf('Tampered digest column'), idTamperedDigest); // write-time-exception: corrupt only content_digest after valid staging; stageChannelMessageSource rejects mismatched digest and body
      tamperDb
        .prepare('UPDATE channel_message_sources SET body_text = ? WHERE source_id = ?')
        .run('Tampered message payload', idTamperedBody); // write-time-exception: corrupt only body_text after valid staging; stageChannelMessageSource rejects mismatched digest and body
    } finally {
      tamperDb.close();
    }

    const tamperedDigest = await readChannelMessageSources(dataRoot, {
      workspaceId,
      channelId: 'ch-1',
      bindingId: 'b-1',
      generation: 1,
      items: [{ sourceId: idTamperedDigest, contentDigest }],
    });
    expect(tamperedDigest.items).toEqual([]);
    expect(tamperedDigest.missingOrInvalid).toEqual([idTamperedDigest]);

    const tamperedBody = await readChannelMessageSources(dataRoot, {
      workspaceId,
      channelId: 'ch-1',
      bindingId: 'b-1',
      generation: 1,
      items: [{ sourceId: idTamperedBody, contentDigest }],
    });
    expect(tamperedBody.items).toEqual([]);
    expect(tamperedBody.missingOrInvalid).toEqual([idTamperedBody]);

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
    expect(readBoth.items).toMatchObject([{ sourceId: id2, bodyText: identicalText }]);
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
    const { dataRoot, ownerId, workspaceId, wsDbPath } = await seededWorkspace();
    const { id: healthyWorkspaceId } = await createWorkspaceOffMain(dataRoot, {
      caller: {
        kind: 'user',
        userId: ownerId,
        isDeploymentAdministrator: false,
        closed: EMPTY_CLOSED_THREADS,
      },
      requestId: randomUUID(),
      name: 'Healthy sibling',
    });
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
