// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ArtifactVersionRecord } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testEntityId } from '../../test-support/entity-ids.js';
import type { ArtifactVersionCommit } from '../control-store-product-records.js';
import { publishWorkspaceArtifactVersion } from './artifact-version-records.js';
import { FileStorageAdmission } from './file-admission.js';
import { ArtifactPayloadCleanupError } from './file-payload.js';
import { artifactFilePayloadPath } from './file-records.js';

const roots: string[] = [];

function createFixture(tag: string) {
  const root = mkdtempSync(join(tmpdir(), `a6-stage-sync-${tag}-`));
  roots.push(root);
  const workspaceId = testEntityId('ws', `a6-ws-${tag}`);
  const artifactId = testEntityId('ar', `a6-ar-${tag}`);
  const workspaceRoot = join(root, 'workspaces', workspaceId);
  mkdirSync(workspaceRoot, { recursive: true });
  const body = `artifact payload for ${tag}\n`;
  const contentDigest = `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;
  const recordedAt = '2026-12-21T00:00:00.000Z';
  const requestId = `req_${tag}`;
  const commandKey = `cmd_${tag}`;
  const inputHash = `sha256:${createHash('sha256').update(commandKey).digest('hex')}`;
  const record: ArtifactVersionRecord = {
    artifact: {
      id: artifactId,
      workspaceId,
      threadId: null,
      turnId: null,
      kind: 'file',
      title: `Artifact ${tag}`,
      status: 'ready',
      summary: null,
      version: 1,
      content: { format: 'text', body },
      contentDigest,
      lastMutationRequestId: requestId,
      origin: {
        kind: 'imported',
        sourceKind: 'direct-import',
        sourceId: requestId,
        sourceDigest: contentDigest,
        actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        requestId,
        recordedAt,
      },
      createdAt: recordedAt,
      updatedAt: recordedAt,
    },
    version: {
      version: 1,
      contentDigest,
      threadId: null,
      turnId: null,
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      requestId,
      recordedAt,
    },
  };
  const commit: ArtifactVersionCommit = {
    artifactId,
    version: 1,
    previousVersion: 0,
    commandKey,
    inputHash,
    contentDigest,
    threadId: null,
    turnId: null,
    referenceId: null,
  };
  const stage = dirname(dirname(artifactFilePayloadPath(workspaceRoot, artifactId, 1, commandKey)));
  const stageParent = dirname(stage);
  const admission = new FileStorageAdmission(
    root,
    () => 0n,
    () => 10_000_000n
  );
  return { root, workspaceRoot, record, commit, stage, stageParent, admission };
}

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Artifact stage rename and pre-submit cleanup ownership', () => {
  it('A6: removes owned installed stage and syncs its parent when stage-parent sync fails after move before accept', async () => {
    const f = createFixture('cleanup-ok');
    const reservation = f.admission.reserve({
      stagingBytes: 4_096n,
      extractionBytes: 0n,
      derivativeBytes: 0n,
      publicationBytes: 4_096n,
    });
    let releases = 0;
    const realRelease = reservation.release.bind(reservation);
    const trackedReservation = {
      ...reservation,
      release: () => {
        releases += 1;
        realRelease();
      },
    };

    const realOpen = fsPromises.open.bind(fsPromises);
    let postMoveParentSyncs = 0;
    let cleanupParentSyncs = 0;
    vi.spyOn(fsPromises, 'open').mockImplementation((async (path, ...rest) => {
      const handle = await realOpen(path, ...rest);
      if (String(path) === f.stageParent) {
        const realSync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementation(async () => {
          if (existsSync(f.stage) && postMoveParentSyncs === 0) {
            postMoveParentSyncs += 1;
            throw new Error('EIO: stage parent sync failed after rename');
          }
          await realSync();
          if (postMoveParentSyncs > 0 && !existsSync(f.stage)) {
            cleanupParentSyncs += 1;
          }
        });
      }
      return handle;
    }) as typeof fsPromises.open);
    syncBuiltinESMExports();

    const accept = vi.fn(async () => {});
    await expect(
      publishWorkspaceArtifactVersion({
        workspaceRoot: f.workspaceRoot,
        record: f.record,
        commit: f.commit,
        preparedReservation: trackedReservation,
        accept,
        readAccepted: () => undefined,
      })
    ).rejects.toThrow('EIO: stage parent sync failed after rename');

    expect(postMoveParentSyncs).toBe(1);
    expect(accept).not.toHaveBeenCalled();
    expect(existsSync(f.stage)).toBe(false);
    expect(cleanupParentSyncs).toBeGreaterThanOrEqual(1);
    expect(releases).toBe(1);
  });

  it('A6: retains reservation and throws ArtifactPayloadCleanupError when installed stage cleanup sync fails', async () => {
    const f = createFixture('cleanup-fail');
    const reservation = f.admission.reserve({
      stagingBytes: 4_096n,
      extractionBytes: 0n,
      derivativeBytes: 0n,
      publicationBytes: 4_096n,
    });
    let releases = 0;
    const realRelease = reservation.release.bind(reservation);
    const trackedReservation = {
      ...reservation,
      release: () => {
        releases += 1;
        realRelease();
      },
    };

    const realOpen = fsPromises.open.bind(fsPromises);
    let failedCount = 0;
    vi.spyOn(fsPromises, 'open').mockImplementation((async (path, ...rest) => {
      const handle = await realOpen(path, ...rest);
      if (String(path) === f.stageParent) {
        const realSync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementation(async () => {
          if (existsSync(f.stage) || failedCount > 0) {
            failedCount += 1;
            throw new Error(`EIO: parent sync failed #${failedCount}`);
          }
          await realSync();
        });
      }
      return handle;
    }) as typeof fsPromises.open);
    syncBuiltinESMExports();

    const caught = await publishWorkspaceArtifactVersion({
      workspaceRoot: f.workspaceRoot,
      record: f.record,
      commit: f.commit,
      preparedReservation: trackedReservation,
      accept: async () => {},
      readAccepted: () => undefined,
    }).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(ArtifactPayloadCleanupError);
    const aggregate = (caught as ArtifactPayloadCleanupError).cause as AggregateError;
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect(aggregate.errors.map((cause) => (cause instanceof Error ? cause.message : ''))).toEqual(
      expect.arrayContaining(['EIO: parent sync failed #1', 'EIO: parent sync failed #2'])
    );
    expect(releases).toBe(0);
    // Clean up reservation after asserting it stayed held.
    realRelease();
  });

  it('A6: never removes a foreign EEXIST stage winner', async () => {
    const f = createFixture('foreign-winner');
    mkdirSync(f.stage, { recursive: true });
    writeFileSync(join(f.stage, 'commit.json'), JSON.stringify(f.commit));
    writeFileSync(join(f.stage, 'foreign.marker'), 'winner-bytes');

    const reservation = f.admission.reserve({
      stagingBytes: 4_096n,
      extractionBytes: 0n,
      derivativeBytes: 0n,
      publicationBytes: 4_096n,
    });
    let releases = 0;
    const realRelease = reservation.release.bind(reservation);
    const trackedReservation = {
      ...reservation,
      release: () => {
        releases += 1;
        realRelease();
      },
    };

    await expect(
      publishWorkspaceArtifactVersion({
        workspaceRoot: f.workspaceRoot,
        record: f.record,
        commit: f.commit,
        preparedReservation: trackedReservation,
        accept: async () => {},
        readAccepted: () => undefined,
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });

    expect(existsSync(join(f.stage, 'foreign.marker'))).toBe(true);
    expect(releases).toBe(1);
  });
});
