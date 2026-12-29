// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId, type PolicyDocumentV1, PolicyDocumentV1Schema } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import {
  narrowPolicyOnRestoreInTx,
  planPolicyRestoreNarrowing,
  readPolicyHeadIdInTx,
  readPolicyRevisionInTx,
  writePublishedPolicyRevisionInTx,
} from '../policy/policy-revision-sql.js';
import { recordProductPermissionDecisionInTx } from '../policy/policy-storage.js';
import { controlStoreFor } from './control-store.js';
import { writeInstallationAuditIdInTx } from './installation-audit.js';
import { applyNativeScopeMigrations } from './migrate.js';

const roots: string[] = [];
const scope = { kind: 'server' } as const;
const userId = allocateEntityId('usr');
const workspaceId = allocateEntityId('ws');
const other = allocateEntityId('ws');
const now = '2026-12-28T10:00:00.000Z';
const human = { kind: 'human', id: userId } as const;
const actor = { kind: 'user', id: userId } as const;
const anchor = { owner: { kind: 'workspace', workspaceId }, kind: 'workspace', id: workspaceId };
const tool = { kind: 'mcp-tool', workspaceId, serverId: 'school', toolName: 'update' };
const finite = {
  id: 'one-use',
  kind: 'permission',
  state: 'active',
  effect: 'allow',
  grant: { kind: 'ordinary' },
  author: human,
  authority: { kind: 'human', userId },
  authoredAt: now,
  scope: { subjects: [human], actions: ['tool.use'], resources: [tool] },
  lifetime: { anchor, uses: 1 },
};
const exact = {
  workspaceId,
  actionOrigin: 'connector' as const,
  connectionId: policyDigest('school'),
  actionId: 'update',
  actionVersion: policyDigest('version'),
};
const exception = {
  ...finite,
  id: 'outside',
  scope: {
    subjects: [human],
    actions: ['action.execute'],
    resources: [{ kind: 'external-action', ...exact }],
  },
  lifetime: { anchor },
};
const restriction = { ...finite, id: 'deny', effect: 'prohibit', lifetime: { anchor } };
const gate = {
  kind: 'binding',
  id: 'review',
  author: human,
  authority: finite.authority,
  authoredAt: now,
  scope: finite.scope,
  inputDisclosure: finite.scope,
  lifetime: finite.lifetime,
  state: 'active',
  operation: 'mcp.call-tool',
  stage: 'decide',
  mode: 'gate',
  participant: { kind: 'deterministic', id: 'review', version: policyDigest('review') },
  order: 0,
  timeoutMs: 100,
  failure: 'escalate-to-human',
  circuit: { failures: 2, recoveryAfterMs: 100 },
};
const unrelated = {
  ...exception,
  id: 'other-version',
  scope: {
    ...exception.scope,
    resources: [
      { kind: 'external-action', ...exact, actionVersion: policyDigest('other-version') },
    ],
  },
};
const document = PolicyDocumentV1Schema.parse({
  schemaVersion: 1,
  groups: [{ id: 'teachers', members: [userId] }],
  statements: [finite, exception, restriction, gate, unrelated],
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function openRoot() {
  const root = mkdtempSync(join(tmpdir(), 'policy-restore-'));
  roots.push(root);
  const path = join(root, 'core.sqlite');
  return { root, path, db: new Database(path) };
}

function publish(db: Database.Database, value: PolicyDocumentV1) {
  const revisionId = policyDigest(randomUUID());
  controlStoreFor(db).write((tx) => {
    const first = ensureInitialPolicyRevisionInTx(tx, scope);
    const decisionId = allocateEntityId('pd');
    const event = prepareAuditEvent({
      actor,
      permissionDecisionId: decisionId,
      category: 'approval',
      action: 'policy.write',
      resource: 'policy:server',
      outcome: 'succeeded',
      summary: 'Publish Server Policy.',
      now: new Date(now),
    });
    appendAuditEvent(tx, event);
    recordProductPermissionDecisionInTx(tx, {
      ownerScope: 'server',
      workspaceId: null,
      decision: {
        decisionId,
        action: 'workspace.configure',
        result: 'allow',
        reasonCode: 'granted',
        policyEngineVersion: 'nanocore-policy:v1',
        policySnapshotId: first.revisionId,
        subjectSummary: { principal: human },
        resourceSummary: { kind: 'policy', scope },
        contextSummary: { operation: 'policy.write' },
        enforcementPoint: 'policy.write@decide',
        auditEventId: event.id,
        now,
      },
    });
    writePublishedPolicyRevisionInTx(tx, scope, first.revisionId, {
      scope,
      revisionId,
      predecessorRevisionId: first.revisionId,
      origin: 'publication',
      contentDigest: policyDigest(value),
      documentSchemaVersion: 1,
      requiredFormatVersion: 1,
      document: value,
      initial: null,
      publication: {
        proposer: human,
        rationale: 'Publish for restore.',
        decisionId,
        decidingActor: actor,
        requestKey: randomUUID(),
        originalInputHash: policyDigest(value),
        targetGenerationDigest: policyDigest('generation'),
        candidate: null,
        approvalRequestId: null,
        rollbackSourceRevisionId: first.revisionId,
      },
      auditEventId: event.id,
      publishedAt: now,
      extensions: null,
    });
  });
  return revisionId;
}

it('A-STO-35: migrates populated Core history with foreign keys on, or rolls the entire journal step back', () => {
  const { root, db } = openRoot();
  try {
    const prior = join(root, 'journal');
    cpSync(fileURLToPath(new URL('../../drizzle/core', import.meta.url)), prior, {
      recursive: true,
    });
    const meta = join(prior, 'meta/_journal.json');
    const journal: { entries: { tag: string }[] } = JSON.parse(readFileSync(meta, 'utf8'));
    const index = journal.entries.findIndex((entry) =>
      entry.tag.endsWith('_policy_restore_narrowing')
    );
    expect(index).toBeGreaterThan(0);
    writeFileSync(meta, JSON.stringify({ ...journal, entries: journal.entries.slice(0, index) }));
    applyNativeScopeMigrations(db, 'core', prior);
    const head = publish(db, document);
    const rows = () => db.prepare('SELECT * FROM policy_revisions ORDER BY revision_id').all();
    const before = rows();
    const indexes = () =>
      db
        .prepare(
          "SELECT name,sql FROM sqlite_schema WHERE type='index' AND tbl_name='policy_revisions' ORDER BY name"
        )
        .all();
    const originalIndexes = indexes();
    expect(before).toHaveLength(2);
    const ledger = () => db.prepare('SELECT * FROM __drizzle_migrations').all();
    const previous = ledger();
    const sql = join(prior, `${journal.entries[index]!.tag}.sql`);
    writeFileSync(
      meta,
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, index + 1) })
    );
    writeFileSync(
      sql,
      `${readFileSync(sql, 'utf8')}\n--> statement-breakpoint\nINSERT INTO missing_policy_fixture VALUES(1);`
    );
    expect(() => applyNativeScopeMigrations(db, 'core', prior)).toThrow(
      /missing_policy_fixture|SQLITE_ERROR/
    );
    expect(rows()).toEqual(before);
    expect(ledger()).toEqual(previous);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    applyNativeScopeMigrations(db, 'core');
    expect(rows()).toEqual(before);
    expect(indexes()).toEqual(originalIndexes);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.prepare('SELECT revision_id FROM policy_heads').get()).toEqual({ revision_id: head });
    expect(
      controlStoreFor(db).read((tx) => readPolicyRevisionInTx(tx, scope, head)?.document)
    ).toEqual(document);
    expect(() => db.exec('DELETE FROM policy_revisions')).toThrow(/immutable/);
    expect(() => db.exec('UPDATE policy_heads SET revision_id=revision_id')).toThrow(/predecessor/);
  } finally {
    db.close();
  }
});

function setup(value = document) {
  const { db, path } = openRoot();
  applyNativeScopeMigrations(db, 'core');
  db.prepare(
    "INSERT INTO users (id,display_name,email) VALUES (?,'Admin','admin@example.test')"
  ).run(userId);
  db.prepare(
    `INSERT INTO workspace_registry (workspace_id,owner_user_id,status,lifecycle_state,active_db_generation,revision,created_at,updated_at) VALUES (?,?,'active','active',2,3,?,?)`
  ).run(workspaceId, userId, now, now);
  const expectedHeadRevisionId = publish(db, value);
  const restore = {
    kind: 'workspace' as const,
    workspaceId,
    requestedBy: userId,
    requestId: randomUUID(),
    generation: 2,
  };
  const loss = { finite: [{ kind: 'workspace' as const, workspaceId }], writes: [exact] };
  const plan = planPolicyRestoreNarrowing(value, loss, workspaceId);
  const input = { expectedHeadRevisionId, restore, loss, plan, now };
  return { db, path, input };
}

function evidence(db: Database.Database) {
  return db
    .prepare(
      `SELECT revision_id AS head, (SELECT COUNT(*) FROM policy_revisions) AS revisions, (SELECT COUNT(*) FROM audit_events) AS audits, (SELECT COUNT(*) FROM permission_decisions) AS decisions FROM policy_heads`
    )
    .get();
}

it('A-POL-102, A-EVD-8: one scoped successor closes the spent allow and only the exact lost binding across restart, without deciding a publication', () => {
  const { db, path, input } = setup();
  let id: string;
  try {
    expect(input.plan.removed.map((s) => s.id)).toEqual(['one-use', 'outside']);
    expect(input.plan.blocked).toEqual([]);
    id = controlStoreFor(db).write((tx) => narrowPolicyOnRestoreInTx(tx, input))!;
    expect(evidence(db)).toEqual({ head: id, revisions: 3, audits: 3, decisions: 1 });
  } finally {
    db.close();
  }
  const reopened = new Database(path);
  try {
    applyNativeScopeMigrations(reopened, 'core');
    const store = controlStoreFor(reopened);
    const record = store.read((tx) => readPolicyRevisionInTx(tx, scope, id))!;
    expect(record).toMatchObject({
      origin: 'restore-authority-narrowing',
      predecessorRevisionId: input.expectedHeadRevisionId,
      publication: null,
      initial: null,
      restore: {
        decidingActor: { kind: 'system', id: 'openkit-restore', responsibleUserId: userId },
      },
    });
    expect(record.document).toEqual({ ...document, statements: document.statements.slice(2) });
    expect(
      store.read((tx) => readPolicyRevisionInTx(tx, scope, input.expectedHeadRevisionId)?.document)
    ).toEqual(document);
    expect(
      reopened
        .prepare(
          `SELECT r.decision_id,a.permission_decision_id,a.category,a.action,a.request_id,a.resource,a.resource_revision FROM policy_revisions r JOIN audit_events a USING (audit_event_id) WHERE r.revision_id=?`
        )
        .get(id)
    ).toEqual({
      decision_id: null,
      permission_decision_id: null,
      category: 'system',
      action: 'policy.restore-authority-narrowing',
      request_id: input.restore.requestId,
      resource: `workspace:${workspaceId}`,
      resource_revision: 2,
    });
    const later = publish(reopened, document);
    const before = evidence(reopened);
    expect(store.write((tx) => narrowPolicyOnRestoreInTx(tx, input))).toBe(id);
    expect(store.read((tx) => readPolicyHeadIdInTx(tx, scope))).toBe(later);
    expect(() =>
      store.write((tx) =>
        narrowPolicyOnRestoreInTx(tx, { ...input, loss: { ...input.loss, writes: [] } })
      )
    ).toThrow();
    expect(evidence(reopened)).toEqual(before);
  } finally {
    reopened.close();
  }
});

it('A-POL-102: unrelated loss records no revision or Audit and no incomplete action selector can remove an exception', () => {
  const { db, input } = setup();
  try {
    const store = controlStoreFor(db);
    const before = evidence(db);
    const loss = { finite: [{ kind: 'user' as const, userId }], writes: [{ workspaceId: other }] };
    const plan = planPolicyRestoreNarrowing(document, loss, null);
    expect(plan).toEqual({ removed: [], blocked: [] });
    expect(store.write((tx) => narrowPolicyOnRestoreInTx(tx, { ...input, loss, plan }))).toBeNull();
    expect(() =>
      planPolicyRestoreNarrowing(
        document,
        { finite: [], writes: [{ workspaceId, actionId: exact.actionId }] },
        workspaceId
      )
    ).toThrow();
    expect(evidence(db)).toEqual(before);
  } finally {
    db.close();
  }
});

it('A-EVD-9: a different restore request in the bound Audit invalidates readback and receipt recovery', () => {
  const { db, input } = setup();
  try {
    const store = controlStoreFor(db);
    const id = store.write((tx) => narrowPolicyOnRestoreInTx(tx, input))!;
    expect(
      db
        .prepare(
          'UPDATE audit_events SET request_id=? WHERE audit_event_id=(SELECT audit_event_id FROM policy_revisions WHERE revision_id=?)'
        )
        .run(randomUUID(), id).changes
    ).toBe(1);
    const before = evidence(db);
    for (const read of [
      () => store.read((tx) => readPolicyRevisionInTx(tx, scope, id)),
      () => store.write((tx) => narrowPolicyOnRestoreInTx(tx, input)),
    ]) {
      expect(read).toThrow(
        expect.objectContaining({
          diagnostic: expect.objectContaining({ check: 'policy-revision-restore-audit' }),
        })
      );
    }
    expect(evidence(db)).toEqual(before);
  } finally {
    db.close();
  }
});

it('A-FLT-64: a scoped restore cannot split a finite allowance that also reaches another Workspace or Server', () => {
  for (const extra of [
    { ...tool, workspaceId: other },
    { kind: 'container', container: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
  ]) {
    const mixed = PolicyDocumentV1Schema.parse({
      ...document,
      statements: [
        { ...finite, scope: { ...finite.scope, resources: [tool, extra] } },
        exception,
        restriction,
      ],
    });
    const { db, input } = setup(mixed);
    try {
      expect(input.plan.blocked.map((s) => s.id)).toEqual(['one-use']);
      const before = evidence(db);
      expect(() =>
        controlStoreFor(db).write((tx) => narrowPolicyOnRestoreInTx(tx, input))
      ).toThrow();
      expect(evidence(db)).toEqual(before);
    } finally {
      db.close();
    }
  }
});

it('A-POL-34: rejects stale heads, stale generations, extra or missing removals, substitutions and ordinary publication of the forced origin', () => {
  const { db, input } = setup();
  try {
    const store = controlStoreFor(db);
    const before = evidence(db);
    for (const invalid of [
      { ...input, expectedHeadRevisionId: policyDigest('wrong') },
      { ...input, restore: { ...input.restore, generation: 1 } },
      { ...input, plan: { ...input.plan, removed: [] } },
      {
        ...input,
        plan: {
          ...input.plan,
          removed: [...input.plan.removed, { id: 'deny', digest: policyDigest(restriction) }],
        },
      },
      {
        ...input,
        loss: { ...input.loss, writes: [{ ...exact, connectionId: policyDigest('wrong') }] },
      },
      { ...input, decisionId: allocateEntityId('pd') },
    ]) {
      expect(() => store.write((tx) => narrowPolicyOnRestoreInTx(tx, invalid))).toThrow();
      expect(evidence(db)).toEqual(before);
    }
    const ordinary = store.read((tx) =>
      readPolicyRevisionInTx(tx, scope, input.expectedHeadRevisionId)
    )!;
    for (const changed of [
      document.statements.slice(0, 2),
      [...document.statements, { ...finite, id: 'extra' }],
    ]) {
      const widened = PolicyDocumentV1Schema.parse({ ...document, statements: changed });
      expect(() =>
        store.write((tx) =>
          writePublishedPolicyRevisionInTx(tx, scope, input.expectedHeadRevisionId, {
            ...ordinary,
            origin: 'restore-authority-narrowing',
            document: widened,
            contentDigest: policyDigest(widened),
            predecessorRevisionId: input.expectedHeadRevisionId,
            revisionId: policyDigest(randomUUID()),
          })
        )
      ).toThrow();
    }
    expect(() =>
      store.write((tx) => {
        narrowPolicyOnRestoreInTx(tx, input);
        throw new Error('abort activation');
      })
    ).toThrow('abort activation');
    expect(evidence(db)).toEqual(before);
  } finally {
    db.close();
  }
});

it('A-EVD-7: only the system Audit links a genuine initiating decision for this restore request', () => {
  const { db, input } = setup();
  try {
    const store = controlStoreFor(db);
    const decisionId = allocateEntityId('pd');
    store.write((tx) => {
      const event = prepareAuditEvent({
        actor,
        permissionDecisionId: decisionId,
        requestId: input.restore.requestId,
        action: 'workspace.backup-restore',
        category: 'command',
        resource: `workspace:${workspaceId}`,
        outcome: 'succeeded',
        summary: 'Restore admitted.',
        now: new Date(now),
      });
      appendAuditEvent(tx, event);
      recordProductPermissionDecisionInTx(tx, {
        ownerScope: 'server',
        workspaceId: null,
        decision: {
          decisionId,
          action: 'workspace.backup-restore',
          result: 'allow',
          reasonCode: 'granted',
          policyEngineVersion: 'nanocore-policy:v1',
          policySnapshotId: input.expectedHeadRevisionId,
          subjectSummary: { principal: human },
          resourceSummary: { workspaceId },
          contextSummary: { requestId: input.restore.requestId },
          enforcementPoint: 'workspace.backup-restore@decide',
          auditEventId: event.id,
          now,
        },
      });
    });
    const before = evidence(db);
    expect(() =>
      store.write((tx) =>
        narrowPolicyOnRestoreInTx(tx, {
          ...input,
          decisionId,
          restore: { ...input.restore, requestId: randomUUID() },
        })
      )
    ).toThrow();
    expect(evidence(db)).toEqual(before);
    const id = store.write((tx) => narrowPolicyOnRestoreInTx(tx, { ...input, decisionId }));
    expect(
      db
        .prepare(
          'SELECT r.decision_id,a.permission_decision_id FROM policy_revisions r JOIN audit_events a USING (audit_event_id) WHERE r.revision_id=?'
        )
        .get(id)
    ).toEqual({ decision_id: null, permission_decision_id: decisionId });
    db.exec('DROP TRIGGER policy_revisions_no_update');
    const alter = db.prepare('UPDATE policy_revisions SET decision_id=? WHERE revision_id=?');
    expect(() => alter.run(decisionId, id)).toThrow(/CHECK/);
    expect(() => alter.run(null, input.expectedHeadRevisionId)).toThrow(/CHECK/);
    db.pragma('ignore_check_constraints = ON');
    alter.run(decisionId, id);
    db.pragma('ignore_check_constraints = OFF');
    expect(() => store.read((tx) => readPolicyRevisionInTx(tx, scope, id!))).toThrow();
  } finally {
    db.close();
  }
});

it('A-FLT-98: whole restore binds the new installation and does not keep a write exception when the entire Workspace history is lost', () => {
  const { db, input } = setup();
  try {
    const store = controlStoreFor(db);
    const loss = { finite: [], writes: [{ workspaceId }] };
    const plan = planPolicyRestoreNarrowing(document, loss, null);
    expect(plan.removed.map((s) => s.id)).toEqual(['outside', 'other-version']);
    const whole = {
      ...input,
      restore: { kind: 'server' as const, backupId: 'backup-a' },
      loss,
      plan,
    };
    expect(() => store.write((tx) => narrowPolicyOnRestoreInTx(tx, whole))).toThrow();
    const id = store.write((tx) => {
      const event = prepareAuditEvent({
        actor: { kind: 'system', id: 'openkit-restore', responsibleUserId: null },
        action: 'backup.restore',
        resource: 'backup:backup-a',
        outcome: 'succeeded',
        summary: 'Restored backup.',
        now: new Date(now),
      });
      appendAuditEvent(tx, event);
      writeInstallationAuditIdInTx(tx, { auditEventId: event.id, now, allowReplace: true });
      return narrowPolicyOnRestoreInTx(tx, whole);
    });
    expect(
      store.read((tx) =>
        readPolicyRevisionInTx(tx, scope, id!)?.document.statements.map((s) => s.id)
      )
    ).toEqual(['one-use', 'deny', 'review']);
    db.exec('DROP TRIGGER policy_revisions_no_update');
    const change = db.prepare('UPDATE policy_revisions SET origin=? WHERE revision_id=?');
    expect(() => change.run('unknown-origin', id)).toThrow(/CHECK/);
    db.pragma('ignore_check_constraints = ON');
    change.run('unknown-origin', id);
    db.pragma('ignore_check_constraints = OFF');
    expect(() => store.read((tx) => readPolicyRevisionInTx(tx, scope, id!))).toThrow();
  } finally {
    db.close();
  }
});
