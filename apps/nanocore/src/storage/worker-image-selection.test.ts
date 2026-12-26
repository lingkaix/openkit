import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { workerImageSelections } from '../worker-environments/worker-environment-storage-ops.js';
import { maintainWorkerImage } from '../worker-environments/worker-image-maintenance.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';

const roots: string[] = [];
afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-selection-'));
  roots.push(root);
  mkdirSync(dirname(coreDbPath(root)), { recursive: true });
  const db = new Database(coreDbPath(root));
  applyNativeScopeMigrations(db, 'core');
  return { db, history: workerImageSelections(root) };
}

const agentId = 'worker-a';
const previous = `sha256:${'a'.repeat(64)}`;
const digest = `sha256:${'b'.repeat(64)}`;
const key = `execution.worker_image_selected:${agentId}:${digest}`;

it('keeps one versioned selection per Agent and platform image, without reading or rewriting the body', async () => {
  const { db, history } = fixture();
  try {
    expect(await history.has(agentId, digest)).toBe(false);
    await history.record(agentId, digest);
    expect(await history.has('worker-b', digest)).toBe(false);
    expect(await history.has(agentId, previous)).toBe(false);
    const read = db.prepare('SELECT schema_version, value FROM server_settings WHERE key = ?');
    expect(read.get(key)).toEqual({ schema_version: 1, value: '{}' });
    db.prepare('UPDATE server_settings SET value = ? WHERE key = ?').run('future', key);
    await history.record(agentId, digest);
    expect(await history.has(agentId, digest)).toBe(true);
    expect(read.get(key)).toEqual({ schema_version: 1, value: 'future' });
    db.prepare('UPDATE server_settings SET schema_version = 2 WHERE key = ?').run(key);
    await expect(history.has(agentId, digest)).rejects.toThrow();
    await expect(history.record(agentId, digest)).rejects.toThrow();
    expect(read.get(key)).toEqual({ schema_version: 2, value: 'future' });
  } finally {
    db.close();
  }
});

it('stores the final refusal and the permission requested when it expires after defaults admission', async () => {
  const { db, history } = fixture();
  const repository = 'ghcr.io/example/openkit-worker-runtimes';
  const responsibleUserId = 'usr_00000000-0000-7000-8000-000000000001';
  const statementDigest = `sha256:${'c'.repeat(64)}`;
  const platform = 'linux/amd64';
  const active = {
    digest: previous,
    releaseTag: 'v0.2.0-rc.9',
    platform,
    defaultsDigest: previous,
    layoutDigest: previous,
  };
  let expired = false;
  const outcomes: unknown[] = [];
  try {
    const notice = await maintainWorkerImage({
      agentId,
      reference: previous,
      release: {
        reference: `${repository}@sha256:${'e'.repeat(64)}`,
        releaseTag: 'v0.2.0-rc.10',
        platforms: [
          { platform, digest },
          { platform: 'linux/arm64', digest: `sha256:${'f'.repeat(64)}` },
        ],
      },
      history: { ...history, sources: async () => [`${repository}@${previous}`] },
      selected: async () => previous,
      active: async () => active,
      authorize: async () =>
        expired
          ? { effect: 'deny', reason: 'permission_expired' }
          : {
              effect: 'allow',
              reason: 'association-grant',
              responsibleUserId,
              statementId: 'upkeep',
              statementDigest,
              policyRevision: `sha256:${'d'.repeat(64)}`,
            },
      prepare: async () => ({
        ...active,
        digest,
        admit: async () => {
          expired = true;
        },
      }),
      plan: async () => async () => {
        throw new Error('Unexpected file write');
      },
      reload: async () => true,
      onOutcome: (value) => outcomes.push(value),
    });
    expect(notice?.code).toBe('worker_image_update_permission_expired');
    expect(outcomes).toEqual([null]);
    const row = db
      .prepare(`SELECT a.outcome, d.result, d.reason_code,
      json_extract(a.actor_json, '$.responsibleUserId') AS author,
      json_extract(d.context_summary_json, '$.statementId') AS statementId,
      json_extract(d.context_summary_json, '$.statementDigest') AS statementDigest
      FROM audit_events a JOIN permission_decisions d ON d.audit_event_id = a.audit_event_id
      WHERE a.action = 'worker_environment.maintenance.applied'`)
      .get();
    expect(row).toEqual({
      outcome: 'denied',
      result: 'deny',
      reason_code: 'permission_expired',
      author: responsibleUserId,
      statementId: 'upkeep',
      statementDigest,
    });
  } finally {
    db.close();
  }
});

it.each(['succeeded', 'failed'] as const)(
  'links a %s selection attempt to its actual author and statement',
  async (outcome) => {
    const { db, history } = fixture();
    const responsibleUserId = 'usr_00000000-0000-7000-8000-000000000001';
    const actor = { kind: 'system', id: 'worker-environment-maintenance', responsibleUserId };
    try {
      const eventId = await history.audit({
        agentId,
        previous,
        digest,
        outcome,
        decision: {
          effect: 'allow',
          reason: 'association-grant',
          responsibleUserId,
          statementId: 'upkeep',
          statementDigest: `sha256:${'c'.repeat(64)}`,
          policyRevision: `sha256:${'d'.repeat(64)}`,
        },
      });
      const rows = db
        .prepare(`SELECT a.audit_event_id, a.actor_json, a.summary, a.outcome, d.subject_summary_json, d.context_summary_json, d.policy_snapshot_id
      FROM audit_events a JOIN permission_decisions d ON d.audit_event_id = a.audit_event_id
      WHERE a.action = 'worker_environment.maintenance.applied' AND a.resource = ?`)
        .all(`agent:${agentId}`);
      expect(rows).toHaveLength(1);
      const row = rows[0] as Record<string, string>;
      expect(eventId).toBe(row.audit_event_id);
      expect(JSON.parse(row.actor_json!)).toEqual(actor);
      expect(JSON.parse(row.subject_summary_json!)).toEqual(actor);
      expect(JSON.parse(row.context_summary_json!)).toMatchObject({
        statementId: 'upkeep',
        statementDigest: `sha256:${'c'.repeat(64)}`,
      });
      expect(row.policy_snapshot_id).toBe(`sha256:${'d'.repeat(64)}`);
      expect(row.summary).toContain(previous);
      expect(row.summary).toContain(digest);
      expect(row.outcome).toBe(outcome);
    } finally {
      db.close();
    }
  }
);
