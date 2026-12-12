// openkit-test-platform: posix
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { FsStore } from '../lib/store.js';
import { createTestStore } from '../test-support/store.js';
import { admitTestThreadRun } from '../test-support/thread-session-report.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openWorkspaceDb } from './db.js';
import { readTurnSandboxRun } from './turn-launch-records.js';

const roots: string[] = [];
const actor = { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' } as const;

afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Keep an unlaunched sibling and two launches with distinct attachments in one Workspace. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'native-turn-lineage-'));
  roots.push(root);
  const store = createTestStore({ dataRoot: root });
  const { id: workspaceId } = await store.createWorkspace('Reference owner');
  const { id: threadId } = await store.createThread(workspaceId, 'Bound Thread');
  const sibling = await store.createThread(workspaceId, 'Pending sibling');
  const queue = (id: string) =>
    store.createTurn(workspaceId, id, 'Queued work', actor, null, {
      status: 'pending',
      agentId: 'agent_opencode_server',
      executorKind: 'worker',
    });
  const pending = await queue(sibling.id);
  const db = openWorkspaceDb(root, workspaceId);
  const launch = async (key: string) => {
    const turn = await queue(threadId);
    const launchId = allocateEntityId('as');
    const retainedStorage = {
      storageRef: allocateEntityId('wst'),
      workSlotRef: key,
      attachmentGeneration: 1,
    };
    const run = admitTestThreadRun(db, threadId, turn.id, launchId, {
      environmentPackageSnapshotId: key,
      retainedStorage,
    });
    return { run, turn, launch: { launchId, packageSnapshotId: key, retainedStorage } };
  };
  try {
    const prior = await launch('first');
    prior.run.report('a'.repeat(64));
    prior.run.finish();
    const current = await launch('second');
    await shutdownControlStoreWorkerClient();
    return { root, workspaceId, prior, current, pending };
  } finally {
    db.sqlite.close();
  }
}
/** Compares exact canonical SQL values and retained file bytes, excluding only SQLite WAL/SHM bookkeeping. */
function canonicalTree(root: string): Record<string, Buffer | string> {
  const result: Record<string, Buffer | string> = {};
  const databasePathPattern =
    /^(?:server\/db\/core|workspaces\/(ws_[^/]+)\/db\/(?:workspace|ws_\1\.gen_[1-9][0-9]*)|users\/usr_[^/]+\/db\/user)\.sqlite$/;
  const visit = (directory: string, prefix = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const key = join(prefix, entry.name);
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        result[key] = `link:${readlinkSync(path)}`;
      } else if (entry.isDirectory()) {
        result[key] = 'directory';
        visit(path, key);
      } else if (entry.isFile() && databasePathPattern.test(key)) {
        const sqlite = new Database(path, { readonly: true, fileMustExist: true });
        try {
          result[key] = sqlite.transaction(() => {
            const schema = sqlite
              .prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name')
              .all();
            const tables = sqlite
              .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
              .all() as { name: string }[];
            const rows = tables.map(({ name }) => [
              name,
              sqlite
                .prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
                .raw(true)
                .safeIntegers(true)
                .all()
                .map((row) =>
                  JSON.stringify(row, (_key, value) =>
                    typeof value === 'bigint' ? { integer: value.toString() } : value
                  )
                )
                .sort(),
            ]);
            return Buffer.from(JSON.stringify({ schema, rows }));
          })();
        } finally {
          sqlite.close();
        }
      } else if (entry.isFile()) {
        if (!databasePathPattern.test(key.replace(/-(?:wal|shm)$/, '')))
          result[key] = readFileSync(path);
      } else {
        throw new Error('Canonical fixture contains an unsupported filesystem entry.');
      }
    }
  };
  visit(root);
  return result;
}

describe('native Turn launch lineage', () => {
  it('retains the exact attachment and original launch after a report and a later T1, leaving queued work unbound', async () => {
    const { root, workspaceId, prior, current, pending } = await fixture();
    const reopened = new FsStore({ dataRoot: root });
    const db = openWorkspaceDb(root, workspaceId);
    try {
      for (const { turn, launch } of [prior, current]) {
        const published = reopened.getTurnById(turn.id);
        expect(published).not.toHaveProperty('agentSessionId');
        expect(reopened.getTurnLineage(published)?.launchId).toBe(launch.launchId);
        expect(
          readTurnSandboxRun(db.sqlite, { workspaceId, threadId: turn.threadId, turnId: turn.id })
            ?.launch
        ).toEqual(launch);
      }
      expect(reopened.getTurnById(prior.turn.id).status).toBe('completed');
      expect(reopened.getTurnById(current.turn.id).status).toBe('running');
      expect(reopened.getTurnById(pending.id).status).toBe('pending');
      expect(reopened.getTurnLineage(pending)?.launchId).toBeNull();
    } finally {
      db.sqlite.close();
    }
  });
  it.each(['missing', 'other-thread', 'other-workspace'] as const)(
    'refuses %s evidence without repairing or substituting the later admission',
    async (fault) => {
      const { root, workspaceId, prior, current, pending } = await fixture();
      const db = openWorkspaceDb(root, workspaceId);
      try {
        const affected =
          fault === 'missing'
            ? db.sqlite
                .prepare(
                  "DELETE FROM lifecycle_original_commits WHERE request_id=? AND edge_id='T1'"
                )
                .run(prior.turn.id)
            : db.sqlite
                .prepare(
                  "UPDATE lifecycle_original_commits SET intent_json=json_set(intent_json,?,?) WHERE request_id=? AND edge_id='T1'"
                )
                .run(
                  fault === 'other-thread'
                    ? '$.sandboxAdmission.threadId'
                    : '$.sandboxAdmission.workspaceId',
                  fault === 'other-thread' ? pending.threadId : allocateEntityId('ws'),
                  prior.turn.id
                );
        expect(affected.changes).toBe(1);
      } finally {
        db.sqlite.close();
      }
      const before = canonicalTree(root);
      try {
        const reopened = new FsStore({ dataRoot: root });
        expect(() => reopened.getTurnLineage(prior.turn)).toThrow(
          fault === 'missing'
            ? 'Missing or ambiguous original Turn admission'
            : 'Contradictory original Turn admission'
        );
        expect(reopened.getTurnLineage(current.turn)?.launchId).toBe(current.launch.launchId);
        expect(reopened.getTurnLineage(pending)?.launchId).toBeNull();
      } finally {
        expect(canonicalTree(root)).toEqual(before);
      }
    }
  );
});
