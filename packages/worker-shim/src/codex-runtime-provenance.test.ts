import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type WorkerLineage,
  WorkerRuntimeNativeOriginIndexEntrySchema,
  WorkerRuntimeRawStreamManifestSchema,
} from '@openkit/worker-protocol';
import { describe, expect, it } from 'vitest';
import { CodexRuntimeProvenanceCapture } from './codex-runtime-provenance.js';

const LINEAGE: WorkerLineage = {
  launchId: 'launch_00000000-0000-77f0-b6b1-aa089270d9f1',
  packageSnapshotId: 'pkg_provenance_1',
  requestId: 'req_provenance_1',
  threadId: 'th_00000000-0000-7afc-979f-7b7e3b8d2192',
  turnId: 'tu_00000000-0000-7db2-80a0-e11c10d46caf',
  workspaceId: 'ws_00000000-0000-7d64-afd8-bc49f3d28a3c',
};

describe('Codex runtime provenance capture', () => {
  it('parses the pinned Codex 0.153.4 primary and child rollout snapshots', async () => {
    const fixture = provenanceFixture();
    const primary = readFileSync(snapshotUrl('exec-primary.jsonl'));
    installRolloutBytes(
      fixture.codexHome,
      'root.jsonl',
      readFileSync(snapshotUrl('rollout-root.jsonl'))
    );
    installRolloutBytes(
      fixture.codexHome,
      'child.jsonl',
      readFileSync(snapshotUrl('rollout-child-0001.jsonl'))
    );
    const capture = new CodexRuntimeProvenanceCapture(fixture.options);

    await capture.writePrimaryChunk(primary.subarray(0, 91));
    await capture.writePrimaryChunk(primary.subarray(91));
    await capture.finalize();

    const manifest = WorkerRuntimeRawStreamManifestSchema.parse(
      readJson(fixture.streamManifestPath)
    );
    expect(manifest).toMatchObject({
      adapterVersion: '0.153.4',
      captureStatus: 'complete',
      streams: [
        expect.objectContaining({ streamRef: 'stream-0000.jsonl' }),
        expect.objectContaining({ streamRef: 'stream-0001.jsonl' }),
        expect.objectContaining({ streamRef: 'stream-0002.jsonl' }),
      ],
    });
    expect(readIndex(fixture.nativeOriginIndexPath)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventKind: 'item.completed',
          nativeThreadId: '019f0000-0000-7000-8000-000000000001',
          streamRef: 'stream-0000.jsonl',
        }),
        expect.objectContaining({
          nativeSessionId: '019f0000-0000-7000-8000-000000000001',
          nativeThreadId: '019f0000-0000-7000-8000-000000000002',
          parentNativeThreadId: '019f0000-0000-7000-8000-000000000001',
          runtimeDepth: 1,
          runtimeNickname: 'Curie',
          runtimeRole: 'reviewer',
          streamRef: 'stream-0002.jsonl',
        }),
      ])
    );
  });
});

/** Optional runtime provenance fixture limit overrides. */
interface FixtureOverrides {
  maxStreamCount?: number;
  maxTotalBytes?: number;
}

/**
 * Creates isolated runtime provenance output and Codex-home paths.
 *
 * @param overrides Optional capture-limit overrides.
 * @returns Fixture paths and capture options.
 */
function provenanceFixture(overrides: FixtureOverrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-codex-provenance-'));
  const sessionDir = join(root, 'openkit-session');
  const codexHome = join(root, 'codex-home');

  return {
    codexHome,
    nativeOriginIndexPath: join(sessionDir, 'runtime', 'native-origin-index.jsonl'),
    options: {
      adapterVersion: '0.153.4',
      codexHome,
      lineage: LINEAGE,
      maxStreamCount: overrides.maxStreamCount ?? 8,
      maxTotalBytes: overrides.maxTotalBytes ?? 1024 * 1024,
      nativeOriginIndexPath: join(sessionDir, 'runtime', 'native-origin-index.jsonl'),
      rawStreamsRoot: join(sessionDir, 'runtime', 'raw'),
      streamManifestPath: join(sessionDir, 'runtime', 'raw-streams.json'),
    },
    rawStreamsRoot: join(sessionDir, 'runtime', 'raw'),
    streamManifestPath: join(sessionDir, 'runtime', 'raw-streams.json'),
  };
}

/**
 * Writes exact stable rollout bytes under the standard Codex sessions tree.
 *
 * @param codexHome Isolated Codex home.
 * @param name Rollout filename suffix.
 * @param bytes Exact rollout bytes.
 */
function installRolloutBytes(codexHome: string, name: string, bytes: Uint8Array): void {
  const path = join(codexHome, 'sessions', '2026', '07', '13', `rollout-${name}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

/**
 * Resolves one package-owned pinned Codex snapshot.
 *
 * @param name Snapshot filename.
 * @returns File URL for the snapshot.
 */
function snapshotUrl(name: string): URL {
  return new URL(`../snapshots/codex-0.153.4/${name}`, import.meta.url);
}

/**
 * Reads and validates the emitted native-origin index.
 *
 * @param path Index JSONL path.
 * @returns Validated index entries.
 */
function readIndex(path: string) {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => WorkerRuntimeNativeOriginIndexEntrySchema.parse(JSON.parse(line)));
}

/**
 * Reads a JSON document from disk.
 *
 * @param path JSON file path.
 * @returns Parsed JSON value.
 */
function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}
