import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildPolicyEvaluatedRules } from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { comparePermissionDecisionRules } from '../policy/decision-rules.js';
import { readServerPermissionDecisionsPageOffMain } from '../policy/policy-storage.js';
import { validatePolicyDocument } from '../policy/statements.js';
import { evaluateWorkerMaintenance } from '../policy/worker-environment-maintenance.js';
import { workerImageSelections } from '../worker-environments/worker-environment-storage-ops.js';
import { maintainWorkerImage } from '../worker-environments/worker-image-maintenance.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';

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
  return { db, root, history: workerImageSelections(root) };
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
          ? {
              effect: 'deny',
              reason: 'permission_expired',
              policyRevision: `sha256:${'d'.repeat(64)}`,
              evaluatedRules: buildPolicyEvaluatedRules([
                {
                  document: 'server',
                  statementId: 'upkeep',
                  digest: statementDigest,
                  role: 'matched',
                },
              ]),
            }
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
      json_extract(d.evaluated_rules_json, '$.entries[0].statementId') AS statementId,
      json_extract(d.evaluated_rules_json, '$.entries[0].digest') AS statementDigest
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

it.each([
  'allowed',
  'expired',
  'inactive author',
  'removed',
  'changed',
  'quarantine',
  'manual prohibition',
  'unreadable',
] as const)('reads the deciding Server Policy and its actual Worker rules: %s', async (change) => {
  const { db, root, history } = fixture();
  const author = { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000001' };
  const owner = { kind: 'server' };
  const agent = { owner, kind: 'agent', id: agentId };
  const server = { owner, kind: 'server', id: 'server' };
  const expiry = '2026-12-26T12:00:00.000Z';
  const permission = {
    id: 'upkeep',
    kind: 'permission',
    state: 'active',
    effect: 'allow',
    author,
    grant: { kind: 'worker-environment-maintenance' },
    authority: { kind: 'human', userId: author.id },
    authoredAt: '2026-12-24T00:00:00.000Z',
    lifetime: { anchor: agent, notAfter: expiry },
    scope: {
      subjects: [author],
      actions: ['worker-environment.maintenance-apply'],
      resources: [{ kind: 'container', container: agent }],
    },
  };
  const restriction = {
    ...permission,
    id: 'stop-api',
    effect: 'prohibit',
    grant: { kind: 'ordinary' },
    lifetime: {
      anchor:
        change === 'quarantine'
          ? { owner, kind: 'quarantine', id: 'aud_00000000-0000-7000-8000-000000000001' }
          : server,
    },
    scope: {
      subjects: change === 'manual prohibition' ? [{ kind: 'group', id: 'operators' }] : [author],
      actions: ['api.call'],
      resources: [{ kind: 'container', container: change === 'quarantine' ? agent : server }],
    },
  };
  const document = (...statements: unknown[]) =>
    validatePolicyDocument({
      schemaVersion: 1,
      statements,
      ...(change === 'manual prohibition'
        ? { groups: [{ id: 'operators', members: [author.id] }] }
        : {}),
    });
  const before = document(permission);
  const restricted = change === 'quarantine' || change === 'manual prohibition';
  const absent = change === 'removed' || change === 'changed';
  const final =
    change === 'removed'
      ? document()
      : change === 'changed'
        ? document({ ...permission, lifetime: { anchor: agent } })
        : restricted
          ? document(permission, restriction)
          : before;
  const requestedDigest = effectivePolicyStatementDigest(before.statements[0]!, before);
  const repository = 'ghcr.io/example/openkit-worker-runtimes';
  const platform = 'linux/amd64';
  const active = {
    digest: previous,
    platform,
    releaseTag: 'v0.2.0-rc.9',
    defaultsDigest: previous,
    layoutDigest: previous,
  };
  let admitted = false;
  let writes = 0;
  try {
    await maintainWorkerImage({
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
      authorize: async (requested) => {
        if (admitted && change === 'unreadable') throw new Error('Policy not readable');
        return evaluateWorkerMaintenance(
          admitted ? final : before,
          agentId,
          Date.parse(expiry) - (admitted && change === 'expired' ? 0 : 1),
          () => !admitted || change !== 'inactive author',
          requested
        );
      },
      prepare: async () => ({
        ...active,
        digest,
        admit: async () => {
          admitted = true;
        },
      }),
      plan: async () => async () => {
        writes++;
      },
      reload: async () => true,
    });
    const allowed = change === 'allowed';
    expect(writes).toBe(allowed ? 1 : 0);
    const { decisions } = await readServerPermissionDecisionsPageOffMain(root, CORE_CALLER);
    expect(decisions).toHaveLength(1);
    const decision = decisions[0]!;
    expect(decision.result).toBe(allowed ? 'allow' : 'deny');
    expect(decision.policySnapshotId).toBe(
      change === 'unreadable' ? 'unknown' : policyDigest(final)
    );
    expect(decision.contextSummary).toEqual(
      absent || change === 'unreadable'
        ? { requestedStatementId: 'upkeep', requestedStatementDigest: requestedDigest }
        : {}
    );
    const compared = comparePermissionDecisionRules(decision, { server: final, workspace: null });
    if (change === 'unreadable') {
      expect(decision.evaluatedRules).toBeUndefined();
      expect(compared.rules).toBeNull();
    } else {
      expect(compared).toEqual({
        rulesTruncated: false,
        rules: [
          ...(restricted
            ? [{ document: 'server', statementId: 'stop-api', role: 'decided', state: 'same' }]
            : []),
          ...(absent
            ? []
            : [
                {
                  document: 'server',
                  statementId: 'upkeep',
                  role: allowed ? 'decided' : 'matched',
                  state: 'same',
                },
              ]),
        ],
      });
    }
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
        .prepare(`SELECT a.audit_event_id, a.actor_json, a.summary, a.outcome, d.subject_summary_json, d.context_summary_json, d.evaluated_rules_json, d.policy_snapshot_id
      FROM audit_events a JOIN permission_decisions d ON d.audit_event_id = a.audit_event_id
      WHERE a.action = 'worker_environment.maintenance.applied' AND a.resource = ?`)
        .all(`agent:${agentId}`);
      expect(rows).toHaveLength(1);
      const row = rows[0] as Record<string, string>;
      expect(eventId).toBe(row.audit_event_id);
      expect(JSON.parse(row.actor_json!)).toEqual(actor);
      expect(JSON.parse(row.subject_summary_json!)).toEqual(actor);
      const [rule] = JSON.parse(row.evaluated_rules_json!).entries;
      expect(JSON.parse(row.context_summary_json!)).toEqual({});
      expect({ statementId: rule.statementId, statementDigest: rule.digest }).toMatchObject({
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
