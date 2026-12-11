import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { recordServerAuditEvent } from '../audit-events.js';
import { AutomationStore } from '../lib/automation-store.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createApp } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { verifyWorkspaceDeletionClosure } from '../workspace-deletion-evidence.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, readWorkspaceLifecycle } from './db.js';
import { ensureLayout } from './fs-layout.js';
import { applyMigrations } from './migrate.js';

it('seals the complete recurring graph before deletion removes its Core rows and Audit', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'recurrence-deletion-'));
  const coreDb = openCoreDb(dataRoot);
  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    const localUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspace = await store.createWorkspace('Recurring deletion');
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: workspace.id,
      ownerUserId: localUserId,
    });
    const thread = await store.createThread(workspace.id, 'Historical worker');
    let instant = '2026-10-16T00:00:00.000Z';
    const automationStore = new AutomationStore(coreDb, () => instant);
    const schedule = await automationStore.createAutomation(localUserId, {
      workspaceId: workspace.id,
      threadId: thread.id,
      name: 'Inspect',
      prompt: 'Retained recurring input',
      intervalSeconds: 3600,
    });
    await automationStore.updateAutomation(localUserId, schedule.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: instant,
    });
    const occurrence = (await automationStore.collectScanCandidates(instant))[0]!;
    for (let attempt = 0; attempt < 3; attempt++)
      await automationStore.commitAttempt(occurrence.id, 2, {
        kind: 'failure',
        code: 'selection_unavailable',
      });
    instant = '2026-10-16T03:10:00.000Z';
    await automationStore.collectScanCandidates(instant);
    const tables = ['recurring_schedules', 'recurring_occurrences', 'recurring_expired_ranges'];
    const readGraph = () =>
      tables.map((table) =>
        (
          coreDb.sqlite
            .prepare(`SELECT record_json FROM ${table} WHERE workspace_id = ? ORDER BY id`)
            .all(workspace.id) as { record_json: string }[]
        ).map((row) => JSON.parse(row.record_json))
      );
    const before = readGraph();
    expect(before.every((records) => records.length > 0)).toBe(true);
    const retainedCoreAudit = recordServerAuditEvent({
      coreDb,
      workspaceId: workspace.id,
      action: 'recurring.unrecognized-core-action',
      resource: schedule.id,
      outcome: 'succeeded',
      summary: 'Non-portable Core action remains under its existing disposition.',
    });
    const requestId = randomUUID();
    const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const app = createApp({
      coreDb,
      dataRoot,
      store,
      automationStore,
      releaseIdentity: { releaseTag: null, sourceCommit },
    });
    const archive = await app.request(
      ...operationRequest('workspace.archive', { workspaceId: workspace.id })
    );
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archived' });
    const archived = readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!;
    const remove = () =>
      app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: workspace.id },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              requestId,
              expectedRegistryRevision: archived.revision,
              confirmation: `permanently-delete-workspace:${workspace.id}:${archived.revision}`,
            }),
          }
        )
      );
    const readAudit = () =>
      coreDb.sqlite
        .prepare('SELECT * FROM audit_events WHERE workspace_id = ? ORDER BY audit_event_id')
        .all(workspace.id);
    const originalAudit = readAudit();
    // Refuse the terminal Audit after the earlier statements of the W8 tuple have run.
    coreDb.sqlite.exec(`CREATE TRIGGER refuse_w8_audit BEFORE INSERT ON audit_events
      WHEN NEW.action = 'workspace.delete'
      BEGIN SELECT RAISE(ABORT, 'test W8 Audit rollback'); END`);
    try {
      const refused = await remove();
      expect(refused.ok).toBe(false);
      expect(readWorkspaceLifecycle(coreDb.sqlite, workspace.id)).toEqual(archived);
      expect(readGraph()).toEqual(before);
      expect(readAudit()).toEqual(originalAudit);
      expect(
        coreDb.sqlite
          .prepare('SELECT 1 FROM idempotency_requests WHERE request_id = ?')
          .get(requestId)
      ).toBeUndefined();
    } finally {
      coreDb.sqlite.exec('DROP TRIGGER refuse_w8_audit');
    }
    const response = await remove();
    expect(response.status, await response.clone().text()).toBe(200);
    const request = JSON.parse(
      String(
        coreDb.sqlite
          .prepare(
            "SELECT response_json FROM idempotency_requests WHERE command_name = 'workspace.lifecycle-delete' AND request_id = ?"
          )
          .pluck()
          .get(requestId)
      )
    );
    const root = join(
      dataRoot,
      'server',
      'exports',
      'workspace-closures',
      workspace.id,
      request.closureId!
    );
    const manifest = JSON.parse(readFileSync(join(root, 'workspace-closure.json'), 'utf8'));
    expect.soft(manifest.requiredFeatures).toContain('workspace.recurring-history.v1');
    // The next boot scans every canonical envelope under the data root, including this closure.
    expect(() => ensureLayout(dataRoot)).not.toThrow();
    const verified = verifyWorkspaceDeletionClosure({
      closureRoot: root,
      workspaceId: workspace.id,
      requestId,
      originalOwnerUserId: localUserId,
      sourceRegistryRevision: manifest.sourceRegistryRevision,
      closureId: request.closureId!,
      recoveryBackupId: request.recoveryBackupId!,
      recoveryBackupManifestDigest: request.recoveryBackupManifestDigest!,
    });
    expect.soft(verified.requiredFeatures).toContain('workspace.recurring-history.v1');
    const history = JSON.parse(
      readFileSync(join(root, 'records', 'recurring-history.jsonl'), 'utf8')
    );
    expect(history.sources).toEqual([
      {
        workspaceId: workspace.id,
        schedules: before[0],
        occurrences: before[1],
        expiredRanges: before[2],
        externalAdmissions: [],
      },
    ]);
    const audit = readFileSync(join(root, 'records', 'core-audit-events.jsonl'), 'utf8');
    expect(audit).toContain('recurring.expired-range.record');
    expect(audit).toContain(retainedCoreAudit.id);
    for (const table of tables)
      expect(
        coreDb.sqlite
          .prepare(`SELECT count(*) AS n FROM ${table} WHERE workspace_id = ?`)
          .get(workspace.id)
      ).toEqual({ n: 0 });
    expect(
      coreDb.sqlite
        .prepare(
          "SELECT audit_event_id FROM audit_events WHERE workspace_id = ? AND action LIKE 'recurring.%'"
        )
        .all(workspace.id)
    ).toEqual([{ audit_event_id: retainedCoreAudit.id }]);
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
