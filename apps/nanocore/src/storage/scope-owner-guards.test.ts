// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { prepareAuditEvent } from '../audit-events.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { isNanoHostStorageAvailableOffMain } from '../hosts/nanohost-transport-storage-ops.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { writeLightApp } from '../test-support/workspace-content.js';
import { createVaultUseRecordOffMain } from '../vault/vault-storage.js';
import { prepareDatabases } from './boot-preparation.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { coreDbPath, serverStoragePath, workspaceGenerationPath } from './fs-layout.js';
import { applyNativeScopeMigrations, applyServerOwnerJournal } from './migrate.js';
import { recordNanoHostDatabase } from './user-database.js';

const cleanupFns: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanupFns.splice(0).reverse()) fn();
});

afterAll(disposeCores);

const NOW = '2026-12-25T19:00:00.000Z';

function openMigratedMemoryDb(scope: 'core' | 'user' | 'workspace' | 'app'): Database.Database {
  const db = new Database(':memory:');
  cleanupFns.push(() => db.close());
  applyNativeScopeMigrations(db, scope);
  return db;
}

function openMigratedServerKnowledgeMemoryDb(): Database.Database {
  const db = new Database(':memory:');
  cleanupFns.push(() => db.close());
  applyServerOwnerJournal(db, 'server-knowledge', () => new Database(':memory:'));
  return db;
}

function insertPermissionDecision(
  db: Database.Database,
  opts: {
    readonly decisionId: string;
    readonly ownerScope: string;
    readonly workspaceId: string | null;
    readonly reasonCode?: string;
  }
): void {
  db.prepare(
    `INSERT INTO permission_decisions (
       decision_id, schema_version, owner_scope, workspace_id,
       policy_engine_version, policy_snapshot_id, subject_summary_json,
       action, resource_summary_json, context_summary_json,
       result, reason_code, enforcement_point, created_at
     ) VALUES (?, 1, ?, ?, 'v1', 'snap_1', '{}', 'api.call', '{}', '{}', 'allow', ?, 'test', ?)`
  ).run(opts.decisionId, opts.ownerScope, opts.workspaceId, opts.reasonCode ?? 'allowed', NOW);
}

function insertVaultUseRecord(
  db: Database.Database,
  opts: {
    readonly useId: string;
    readonly ownerScope: string;
    readonly workspaceId: string | null;
    readonly launchId?: string | null;
    readonly auditEventId?: string | null;
  }
): void {
  db.prepare(
    `INSERT INTO vault_use_records (
       use_id, owner_scope, workspace_id, vault_reference_id,
       material_version, resolving_path, grant_id,
       launch_id, outcome, audit_event_id, used_at
     ) VALUES (?, ?, ?, 'vref_1', 1, 'grant', 'grant_1', ?, 'succeeded', ?, ?)`
  ).run(
    opts.useId,
    opts.ownerScope,
    opts.workspaceId,
    opts.launchId ?? null,
    opts.auditEventId ?? null,
    NOW
  );
}

function insertAuditEvent(
  db: Database.Database,
  opts: {
    readonly auditEventId: string;
    readonly workspaceId: string | null;
    readonly notebookAdmissionJson?: string | null;
    readonly supplyPublicationJson?: string | null;
    readonly includeSupplyColumn?: boolean;
  }
): void {
  if (opts.includeSupplyColumn) {
    db.prepare(
      `INSERT INTO audit_events (
         audit_event_id, workspace_id, category, action, outcome, severity,
         summary, created_at, occurred_at, notebook_admission_json,
         supply_publication_json, schema_version
       ) VALUES (?, ?, 'command', 'test.action', 'succeeded', 'info', 'ok', ?, ?, ?, ?, 1)`
    ).run(
      opts.auditEventId,
      opts.workspaceId,
      NOW,
      NOW,
      opts.notebookAdmissionJson ?? null,
      opts.supplyPublicationJson ?? null
    );
    return;
  }
  db.prepare(
    `INSERT INTO audit_events (
       audit_event_id, workspace_id, category, action, outcome, severity,
       summary, created_at, occurred_at, notebook_admission_json, schema_version
     ) VALUES (?, ?, 'command', 'test.action', 'succeeded', 'info', 'ok', ?, ?, ?, 1)`
  ).run(opts.auditEventId, opts.workspaceId, NOW, NOW, opts.notebookAdmissionJson ?? null);
}

function seedWorkspaceOwner(db: Database.Database, workspaceId: string): void {
  db.prepare(
    `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
     VALUES (?, 1, 1, ?)`
  ).run(
    workspaceId,
    JSON.stringify({
      schemaVersion: 1,
      id: workspaceId,
      kind: 'shared',
      createdAt: NOW,
      updatedAt: NOW,
    })
  );
}

const fullSha256 = (hexChar: string): string => `sha256:${hexChar.repeat(64)}`;
const APP_SCHEMA_DIGEST_A = fullSha256('a');
const APP_SCHEMA_DIGEST_B = fullSha256('b');
const APP_SCHEMA_DIGEST_C = fullSha256('c');
const APP_SCHEMA_DIGEST_D = fullSha256('d');
const APP_SCHEMA_DIGEST_E = fullSha256('e');
const APP_SCHEMA_DIGEST_F = fullSha256('f');

function seedAppMetadata(
  db: Database.Database,
  appId: string,
  workspaceId: string,
  schemaDigest: string = APP_SCHEMA_DIGEST_A
): void {
  db.prepare(
    `INSERT INTO app_metadata (
       app_id, workspace_id, schema_version, app_revision, schema_revision,
       schema_digest, lifecycle, created_at, updated_at,
       creator_kind, creator_id, creator_responsible_user_id,
       last_mutator_kind, last_mutator_id, last_mutator_responsible_user_id,
       create_request_id, last_request_id
     ) VALUES (?, ?, 1, 1, 1, ?, 'active', ?, ?, 'user', 'usr_owner', NULL, 'user', 'usr_owner', NULL, ?, ?)`
  ).run(appId, workspaceId, schemaDigest, NOW, NOW, randomUUID(), randomUUID());
}

describe('Core store owner guards (scope-moves-1224)', () => {
  it('refuses foreign permission_decisions and allows server decisions with a Workspace reference', () => {
    const db = openMigratedMemoryDb('core');

    // Foreign owners rejected on INSERT.
    expect(() =>
      insertPermissionDecision(db, {
        decisionId: 'pd_foreign_ws',
        ownerScope: 'workspace',
        workspaceId: 'ws_1',
      })
    ).toThrow(/Core permission_decisions/);
    expect(() =>
      insertPermissionDecision(db, {
        decisionId: 'pd_foreign_user',
        ownerScope: 'user',
        workspaceId: null,
      })
    ).toThrow(/Core permission_decisions/);

    // Lawful server decision without Workspace and borderline lawful Core decision naming a Workspace reference.
    insertPermissionDecision(db, {
      decisionId: 'pd_srv_1',
      ownerScope: 'server',
      workspaceId: null,
    });
    insertPermissionDecision(db, {
      decisionId: 'pd_srv_ws_ref',
      ownerScope: 'server',
      workspaceId: 'ws_ref_1',
    });

    // Non-owner column update allowed; owner_scope update to foreign owner rejected.
    db.prepare(`UPDATE permission_decisions SET reason_code = 'updated' WHERE decision_id = ?`).run(
      'pd_srv_1'
    );
    expect(() =>
      db
        .prepare(`UPDATE permission_decisions SET owner_scope = 'workspace' WHERE decision_id = ?`)
        .run('pd_srv_1')
    ).toThrow(/Core permission_decisions/);
  });

  it('refuses foreign or workspace-bound vault_use_records and allows shared Server secret use by a Worker', () => {
    const db = openMigratedMemoryDb('core');

    expect(() =>
      insertVaultUseRecord(db, {
        useId: 'vu_ws',
        ownerScope: 'workspace',
        workspaceId: 'ws_1',
      })
    ).toThrow(/Core vault_use_records/);
    expect(() =>
      insertVaultUseRecord(db, {
        useId: 'vu_user',
        ownerScope: 'user',
        workspaceId: null,
      })
    ).toThrow(/Core vault_use_records/);
    expect(() =>
      insertVaultUseRecord(db, {
        useId: 'vu_srv_with_ws',
        ownerScope: 'server',
        workspaceId: 'ws_1',
      })
    ).toThrow(/Core vault_use_records/);

    // Borderline lawful write: Worker uses a shared Server secret (workspace_id null in Core vault_use_records;
    // linked Core audit_events carries workspace_id as a reference).
    insertAuditEvent(db, {
      auditEventId: 'aud_shared_secret',
      workspaceId: 'ws_worker_1',
      includeSupplyColumn: true,
    });
    insertVaultUseRecord(db, {
      useId: 'vu_srv_worker',
      ownerScope: 'server',
      workspaceId: null,
      launchId: 'launch_1',
      auditEventId: 'aud_shared_secret',
    });

    db.prepare(`UPDATE vault_use_records SET failure_code = 'none' WHERE use_id = ?`).run(
      'vu_srv_worker'
    );
    expect(() =>
      db
        .prepare(`UPDATE vault_use_records SET workspace_id = 'ws_worker_1' WHERE use_id = ?`)
        .run('vu_srv_worker')
    ).toThrow(/Core vault_use_records/);
    expect(() =>
      db
        .prepare(`UPDATE vault_use_records SET owner_scope = 'workspace' WHERE use_id = ?`)
        .run('vu_srv_worker')
    ).toThrow(/Core vault_use_records/);
  });

  it('refuses foreign or absent-key JSON scopes on Core audit_events while keeping Workspace references lawful', () => {
    const db = openMigratedMemoryDb('core');

    // Foreign and absent-key notebook_admission_json rejected on INSERT.
    for (const [id, json] of [
      ['aud_nb_ws', JSON.stringify({ ownerScope: { kind: 'workspace', workspaceId: 'ws_1' } })],
      ['aud_nb_user', JSON.stringify({ ownerScope: { kind: 'user', userId: 'usr_1' } })],
      ['aud_nb_missing_kind', JSON.stringify({ ownerScope: {} })],
      ['aud_nb_missing_scope', JSON.stringify({})],
      ['aud_nb_invalid', '{not-json'],
    ] as const) {
      expect(() =>
        insertAuditEvent(db, {
          auditEventId: id,
          workspaceId: null,
          notebookAdmissionJson: json,
          includeSupplyColumn: true,
        })
      ).toThrow(/Core audit_events/);
    }

    // Foreign and absent-key supply_publication_json rejected on INSERT.
    for (const [id, json] of [
      [
        'aud_sup_ws',
        JSON.stringify({ version: 1, scope: { kind: 'workspace', workspaceId: 'ws_1' } }),
      ],
      ['aud_sup_missing_kind', JSON.stringify({ version: 1, scope: {} })],
      ['aud_sup_missing_scope', JSON.stringify({ version: 1 })],
    ] as const) {
      expect(() =>
        insertAuditEvent(db, {
          auditEventId: id,
          workspaceId: null,
          supplyPublicationJson: json,
          includeSupplyColumn: true,
        })
      ).toThrow(/Core audit_events/);
    }

    // Lawful server rows: Workspace reference without JSON scopes, server notebook admission, server supply publication.
    insertAuditEvent(db, {
      auditEventId: 'aud_ws_ref',
      workspaceId: 'ws_1',
      includeSupplyColumn: true,
    });
    insertAuditEvent(db, {
      auditEventId: 'aud_srv_nb',
      workspaceId: null,
      notebookAdmissionJson: JSON.stringify({ ownerScope: { kind: 'server' } }),
      includeSupplyColumn: true,
    });
    insertAuditEvent(db, {
      auditEventId: 'aud_srv_sup',
      workspaceId: null,
      supplyPublicationJson: JSON.stringify({ version: 1, scope: { kind: 'server' } }),
      includeSupplyColumn: true,
    });

    // Non-owner column update allowed; JSON scope update to foreign or absent key rejected.
    db.prepare(`UPDATE audit_events SET summary = 'amended' WHERE audit_event_id = ?`).run(
      'aud_srv_nb'
    );
    expect(() =>
      db
        .prepare(`UPDATE audit_events SET notebook_admission_json = ? WHERE audit_event_id = ?`)
        .run(JSON.stringify({ ownerScope: {} }), 'aud_srv_nb')
    ).toThrow(/Core audit_events/);
    expect(() =>
      db
        .prepare(`UPDATE audit_events SET supply_publication_json = ? WHERE audit_event_id = ?`)
        .run(JSON.stringify({ version: 1, scope: {} }), 'aud_srv_sup')
    ).toThrow(/Core audit_events/);
  });
});

describe('User store owner guards (scope-moves-1224)', () => {
  it('refuses foreign permission_decisions and foreign or absent-key notebook_admission_json on audit_events', () => {
    const db = openMigratedMemoryDb('user');

    expect(() =>
      insertPermissionDecision(db, {
        decisionId: 'pd_srv',
        ownerScope: 'server',
        workspaceId: null,
      })
    ).toThrow(/User permission_decisions/);
    expect(() =>
      insertPermissionDecision(db, {
        decisionId: 'pd_ws',
        ownerScope: 'workspace',
        workspaceId: 'ws_1',
      })
    ).toThrow(/User permission_decisions/);
    expect(() =>
      insertPermissionDecision(db, {
        decisionId: 'pd_usr_ws',
        ownerScope: 'user',
        workspaceId: 'ws_1',
      })
    ).toThrow(/User permission_decisions/);

    insertPermissionDecision(db, {
      decisionId: 'pd_usr_ok',
      ownerScope: 'user',
      workspaceId: null,
    });
    db.prepare(`UPDATE permission_decisions SET reason_code = 'updated' WHERE decision_id = ?`).run(
      'pd_usr_ok'
    );
    expect(() =>
      db
        .prepare(`UPDATE permission_decisions SET owner_scope = 'server' WHERE decision_id = ?`)
        .run('pd_usr_ok')
    ).toThrow(/User permission_decisions/);
    expect(() =>
      db
        .prepare(`UPDATE permission_decisions SET workspace_id = 'ws_1' WHERE decision_id = ?`)
        .run('pd_usr_ok')
    ).toThrow(/User permission_decisions/);

    // User audit_events: foreign and absent-key notebook_admission_json rejected.
    for (const [id, json] of [
      ['aud_u_srv', JSON.stringify({ ownerScope: { kind: 'server' } })],
      ['aud_u_ws', JSON.stringify({ ownerScope: { kind: 'workspace', workspaceId: 'ws_1' } })],
      ['aud_u_missing_kind', JSON.stringify({ ownerScope: {} })],
      ['aud_u_missing_scope', JSON.stringify({})],
      ['aud_u_invalid', '{bad'],
    ] as const) {
      expect(() =>
        insertAuditEvent(db, {
          auditEventId: id,
          workspaceId: null,
          notebookAdmissionJson: json,
        })
      ).toThrow(/User audit_events/);
    }

    insertAuditEvent(db, {
      auditEventId: 'aud_u_ok_plain',
      workspaceId: null,
    });
    insertAuditEvent(db, {
      auditEventId: 'aud_u_ok_nb',
      workspaceId: null,
      notebookAdmissionJson: JSON.stringify({ ownerScope: { kind: 'user', userId: 'usr_1' } }),
    });
    db.prepare(`UPDATE audit_events SET summary = 'amended' WHERE audit_event_id = ?`).run(
      'aud_u_ok_nb'
    );
    expect(() =>
      db
        .prepare(`UPDATE audit_events SET notebook_admission_json = ? WHERE audit_event_id = ?`)
        .run(JSON.stringify({ ownerScope: {} }), 'aud_u_ok_nb')
    ).toThrow(/User audit_events/);
  });
});

describe('Workspace store owner guards and dropped unused tables (scope-moves-1224)', () => {
  it('enforces single control_workspaces id while permitting same-id upsert and non-id updates', () => {
    const db = openMigratedMemoryDb('workspace');
    seedWorkspaceOwner(db, 'ws_owner');

    // Same-id upsert MUST pass (correction 2).
    db.prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
       VALUES ('ws_owner', 1, 2, '{"schemaVersion":1,"id":"ws_owner"}')
       ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, record_json = excluded.record_json`
    ).run();
    const row = db.prepare(`SELECT id, revision FROM control_workspaces`).get() as {
      readonly id: string;
      readonly revision: number;
    };
    expect(row).toEqual({ id: 'ws_owner', revision: 2 });

    // Non-id update allowed.
    db.prepare(`UPDATE control_workspaces SET revision = 3 WHERE id = 'ws_owner'`).run();

    // Inserting another Workspace ID or mutating id rejected.
    expect(() => seedWorkspaceOwner(db, 'ws_foreign')).toThrow(/control_workspaces/);
    expect(() =>
      db.prepare(`UPDATE control_workspaces SET id = 'ws_foreign' WHERE id = 'ws_owner'`).run()
    ).toThrow(/control_workspaces/);
  });

  it('refuses foreign permission_decisions, vault_use_records, and audit_events (including absent JSON keys)', () => {
    const db = openMigratedMemoryDb('workspace');

    // Before control_workspaces exists, Workspace writes are rejected.
    expect(() =>
      insertAuditEvent(db, {
        auditEventId: 'aud_before_owner',
        workspaceId: 'ws_owner',
        includeSupplyColumn: true,
      })
    ).toThrow(/Workspace audit_events/);

    seedWorkspaceOwner(db, 'ws_owner');

    // permission_decisions
    expect(() =>
      insertPermissionDecision(db, {
        decisionId: 'pd_srv',
        ownerScope: 'server',
        workspaceId: 'ws_owner',
      })
    ).toThrow(/Workspace permission_decisions/);
    expect(() =>
      insertPermissionDecision(db, {
        decisionId: 'pd_null_ws',
        ownerScope: 'workspace',
        workspaceId: null,
      })
    ).toThrow(/Workspace permission_decisions/);
    expect(() =>
      insertPermissionDecision(db, {
        decisionId: 'pd_other_ws',
        ownerScope: 'workspace',
        workspaceId: 'ws_other',
      })
    ).toThrow(/Workspace permission_decisions/);

    insertPermissionDecision(db, {
      decisionId: 'pd_ws_ok',
      ownerScope: 'workspace',
      workspaceId: 'ws_owner',
    });
    db.prepare(`UPDATE permission_decisions SET reason_code = 'updated' WHERE decision_id = ?`).run(
      'pd_ws_ok'
    );
    expect(() =>
      db
        .prepare(`UPDATE permission_decisions SET workspace_id = 'ws_other' WHERE decision_id = ?`)
        .run('pd_ws_ok')
    ).toThrow(/Workspace permission_decisions/);

    // vault_use_records
    expect(() =>
      insertVaultUseRecord(db, {
        useId: 'vu_srv',
        ownerScope: 'server',
        workspaceId: 'ws_owner',
      })
    ).toThrow(/Workspace vault_use_records/);
    expect(() =>
      insertVaultUseRecord(db, {
        useId: 'vu_null',
        ownerScope: 'workspace',
        workspaceId: null,
      })
    ).toThrow(/Workspace vault_use_records/);
    expect(() =>
      insertVaultUseRecord(db, {
        useId: 'vu_other',
        ownerScope: 'workspace',
        workspaceId: 'ws_other',
      })
    ).toThrow(/Workspace vault_use_records/);

    insertVaultUseRecord(db, {
      useId: 'vu_ws_ok',
      ownerScope: 'workspace',
      workspaceId: 'ws_owner',
    });
    db.prepare(`UPDATE vault_use_records SET failure_code = 'none' WHERE use_id = ?`).run(
      'vu_ws_ok'
    );
    expect(() =>
      db
        .prepare(`UPDATE vault_use_records SET workspace_id = 'ws_other' WHERE use_id = ?`)
        .run('vu_ws_ok')
    ).toThrow(/Workspace vault_use_records/);

    // audit_events: null/foreign workspace_id and foreign/absent-key JSON scopes rejected.
    expect(() =>
      insertAuditEvent(db, {
        auditEventId: 'aud_null_ws',
        workspaceId: null,
        includeSupplyColumn: true,
      })
    ).toThrow(/Workspace audit_events/);
    expect(() =>
      insertAuditEvent(db, {
        auditEventId: 'aud_other_ws',
        workspaceId: 'ws_other',
        includeSupplyColumn: true,
      })
    ).toThrow(/Workspace audit_events/);

    for (const [id, json] of [
      ['aud_nb_srv', JSON.stringify({ ownerScope: { kind: 'server' } })],
      [
        'aud_nb_other_ws',
        JSON.stringify({ ownerScope: { kind: 'workspace', workspaceId: 'ws_other' } }),
      ],
      ['aud_nb_missing_ws', JSON.stringify({ ownerScope: { kind: 'workspace' } })],
      ['aud_nb_missing_kind', JSON.stringify({ ownerScope: {} })],
      ['aud_nb_invalid', '{bad'],
    ] as const) {
      expect(() =>
        insertAuditEvent(db, {
          auditEventId: id,
          workspaceId: 'ws_owner',
          notebookAdmissionJson: json,
          includeSupplyColumn: true,
        })
      ).toThrow(/Workspace audit_events/);
    }

    for (const [id, json] of [
      ['aud_sup_srv', JSON.stringify({ version: 1, scope: { kind: 'server' } })],
      [
        'aud_sup_other_ws',
        JSON.stringify({ version: 1, scope: { kind: 'workspace', workspaceId: 'ws_other' } }),
      ],
      ['aud_sup_missing_ws', JSON.stringify({ version: 1, scope: { kind: 'workspace' } })],
      ['aud_sup_missing_kind', JSON.stringify({ version: 1, scope: {} })],
    ] as const) {
      expect(() =>
        insertAuditEvent(db, {
          auditEventId: id,
          workspaceId: 'ws_owner',
          supplyPublicationJson: json,
          includeSupplyColumn: true,
        })
      ).toThrow(/Workspace audit_events/);
    }

    // Lawful Workspace audits pass and tolerate non-owner column updates.
    insertAuditEvent(db, {
      auditEventId: 'aud_ws_ok',
      workspaceId: 'ws_owner',
      notebookAdmissionJson: JSON.stringify({
        ownerScope: { kind: 'workspace', workspaceId: 'ws_owner' },
      }),
      supplyPublicationJson: JSON.stringify({
        version: 1,
        scope: { kind: 'workspace', workspaceId: 'ws_owner' },
      }),
      includeSupplyColumn: true,
    });
    db.prepare(`UPDATE audit_events SET summary = 'amended' WHERE audit_event_id = ?`).run(
      'aud_ws_ok'
    );
    expect(() =>
      db
        .prepare(`UPDATE audit_events SET notebook_admission_json = ? WHERE audit_event_id = ?`)
        .run(JSON.stringify({ ownerScope: { kind: 'workspace' } }), 'aud_ws_ok')
    ).toThrow(/Workspace audit_events/);
    expect(() =>
      db
        .prepare(`UPDATE audit_events SET supply_publication_json = ? WHERE audit_event_id = ?`)
        .run(JSON.stringify({ version: 1, scope: { kind: 'workspace' } }), 'aud_ws_ok')
    ).toThrow(/Workspace audit_events/);
  });

  it('drops the three unused Workspace tables (workspace_capture_records, resolved_agent_setups, backend_workspace_handles)', () => {
    const db = openMigratedMemoryDb('workspace');
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .pluck()
      .all() as string[];
    expect(tables).not.toContain('workspace_capture_records');
    expect(tables).not.toContain('resolved_agent_setups');
    expect(tables).not.toContain('backend_workspace_handles');
  });
});

describe('App store owner guards (scope-moves-1224)', () => {
  it('enforces single app_metadata identity with same-id upsert and guards App audit_events', () => {
    const db = openMigratedMemoryDb('app');

    // Before app_metadata exists, audit_events writes are rejected.
    expect(() =>
      insertAuditEvent(db, { auditEventId: 'aud_before_app', workspaceId: 'ws_owner' })
    ).toThrow(/App audit_events/);

    seedAppMetadata(db, 'app_1', 'ws_owner');

    // Same-(app_id, workspace_id) upsert and replace MUST pass (correction 2).
    db.prepare(
      `INSERT INTO app_metadata (
         app_id, workspace_id, schema_version, app_revision, schema_revision,
         schema_digest, lifecycle, created_at, updated_at,
         creator_kind, creator_id, creator_responsible_user_id,
         last_mutator_kind, last_mutator_id, last_mutator_responsible_user_id,
         create_request_id, last_request_id
       ) VALUES ('app_1', 'ws_owner', 1, 2, 1, ?, 'active', ?, ?, 'user', 'usr_owner', NULL, 'user', 'usr_owner', NULL, ?, ?)
       ON CONFLICT(app_id) DO UPDATE SET schema_digest = excluded.schema_digest, app_revision = excluded.app_revision`
    ).run(APP_SCHEMA_DIGEST_B, NOW, NOW, randomUUID(), randomUUID());
    db.prepare(
      `INSERT OR REPLACE INTO app_metadata (
         app_id, workspace_id, schema_version, app_revision, schema_revision,
         schema_digest, lifecycle, created_at, updated_at,
         creator_kind, creator_id, creator_responsible_user_id,
         last_mutator_kind, last_mutator_id, last_mutator_responsible_user_id,
         create_request_id, last_request_id
       ) VALUES ('app_1', 'ws_owner', 1, 3, 1, ?, 'active', ?, ?, 'user', 'usr_owner', NULL, 'user', 'usr_owner', NULL, ?, ?)`
    ).run(APP_SCHEMA_DIGEST_C, NOW, NOW, randomUUID(), randomUUID());
    const meta = db
      .prepare(`SELECT app_id, workspace_id, schema_digest, app_revision FROM app_metadata`)
      .get() as {
      readonly app_id: string;
      readonly workspace_id: string;
      readonly schema_digest: string;
      readonly app_revision: number;
    };
    expect(meta).toEqual({
      app_id: 'app_1',
      workspace_id: 'ws_owner',
      schema_digest: APP_SCHEMA_DIGEST_C,
      app_revision: 3,
    });

    // Inserting a second App ID, replacing with a foreign workspace_id for the same app_id, or updating app_id/workspace_id rejected.
    expect(() => seedAppMetadata(db, 'app_2', 'ws_owner', APP_SCHEMA_DIGEST_D)).toThrow(
      /app_metadata/
    );
    expect(() =>
      db
        .prepare(
          `INSERT OR REPLACE INTO app_metadata (
             app_id, workspace_id, schema_version, app_revision, schema_revision,
             schema_digest, lifecycle, created_at, updated_at,
             creator_kind, creator_id, creator_responsible_user_id,
             last_mutator_kind, last_mutator_id, last_mutator_responsible_user_id,
             create_request_id, last_request_id
           ) VALUES ('app_1', 'ws_other', 1, 4, 1, ?, 'active', ?, ?, 'user', 'usr_owner', NULL, 'user', 'usr_owner', NULL, ?, ?)`
        )
        .run(APP_SCHEMA_DIGEST_E, NOW, NOW, randomUUID(), randomUUID())
    ).toThrow(/app_metadata/);
    expect(() =>
      db
        .prepare(
          `INSERT INTO app_metadata (
             app_id, workspace_id, schema_version, app_revision, schema_revision,
             schema_digest, lifecycle, created_at, updated_at,
             creator_kind, creator_id, creator_responsible_user_id,
             last_mutator_kind, last_mutator_id, last_mutator_responsible_user_id,
             create_request_id, last_request_id
           ) VALUES ('app_1', 'ws_other', 1, 4, 1, ?, 'active', ?, ?, 'user', 'usr_owner', NULL, 'user', 'usr_owner', NULL, ?, ?)
           ON CONFLICT(app_id) DO UPDATE SET schema_digest = excluded.schema_digest`
        )
        .run(APP_SCHEMA_DIGEST_F, NOW, NOW, randomUUID(), randomUUID())
    ).toThrow(/app_metadata/);
    expect(() =>
      db.prepare(`UPDATE app_metadata SET app_id = 'app_2' WHERE app_id = 'app_1'`).run()
    ).toThrow(/app_metadata/);
    expect(() =>
      db.prepare(`UPDATE app_metadata SET workspace_id = 'ws_other' WHERE app_id = 'app_1'`).run()
    ).toThrow(/app_metadata/);

    // App audit_events: null workspace_id, foreign workspace_id, or any notebook_admission_json rejected.
    expect(() => insertAuditEvent(db, { auditEventId: 'aud_app_null', workspaceId: null })).toThrow(
      /App audit_events/
    );
    expect(() =>
      insertAuditEvent(db, { auditEventId: 'aud_app_other', workspaceId: 'ws_other' })
    ).toThrow(/App audit_events/);
    expect(() =>
      insertAuditEvent(db, {
        auditEventId: 'aud_app_nb',
        workspaceId: 'ws_owner',
        notebookAdmissionJson: JSON.stringify({
          ownerScope: { kind: 'workspace', workspaceId: 'ws_owner' },
        }),
      })
    ).toThrow(/App audit_events/);

    insertAuditEvent(db, { auditEventId: 'aud_app_ok', workspaceId: 'ws_owner' });
    db.prepare(`UPDATE audit_events SET summary = 'amended' WHERE audit_event_id = ?`).run(
      'aud_app_ok'
    );
    expect(() =>
      db
        .prepare(`UPDATE audit_events SET workspace_id = 'ws_other' WHERE audit_event_id = ?`)
        .run('aud_app_ok')
    ).toThrow(/App audit_events/);
    expect(() =>
      db
        .prepare(`UPDATE audit_events SET notebook_admission_json = '{}' WHERE audit_event_id = ?`)
        .run('aud_app_ok')
    ).toThrow(/App audit_events/);
  });
});

describe('NanoHost upgrade from 0003', () => {
  it('opens an existing 0003 Host store populated across all 16 remaining tables with every surviving field preserved', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nh-upgrade-0004-'));
    cleanupFns.push(() => rmSync(dataRoot, { recursive: true, force: true }));

    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const nhPath = serverStoragePath(dataRoot, 'nanohost');
    rmSync(nhPath, { force: true });
    rmSync(`${nhPath}-wal`, { force: true });
    rmSync(`${nhPath}-shm`, { force: true });
    mkdirSync(dirname(nhPath), { recursive: true });

    const nhDir = fileURLToPath(new URL('../../drizzle/extensions/nanohost/', import.meta.url));
    const journal = JSON.parse(readFileSync(join(nhDir, 'meta', '_journal.json'), 'utf8')) as {
      readonly entries: ReadonlyArray<{
        readonly idx: number;
        readonly when: number;
        readonly tag: string;
      }>;
    };
    const entriesThrough0003 = journal.entries.filter((entry) => entry.idx <= 3);
    expect(entriesThrough0003.map((entry) => entry.tag)).toEqual([
      '0000_baseline',
      '0001_drop_participant_launches',
      '0002_storage_on_host',
      '0003_multi_harness_sandbox',
    ]);

    const nh = new Database(nhPath);
    nh.pragma('journal_mode = WAL');
    nh.pragma('foreign_keys = ON');
    nh.exec(
      `CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`
    );
    for (const entry of entriesThrough0003) {
      const sqlText = readFileSync(join(nhDir, `${entry.tag}.sql`), 'utf8');
      nh.exec(sqlText);
      nh.prepare(`INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)`).run(
        createHash('sha256').update(sqlText).digest('hex'),
        entry.when
      );
    }

    const digest = `sha256:${'a'.repeat(64)}`;
    const epoch = 'hepoch_019af584-8888-7abc-8123-456789abcdef';
    const targetId = 'nh_upg_0004';
    const sandboxId = 'sbxi_019af584-1234-7abc-8123-456789abcdef';
    const harnessId = 'hinst_upg_0004';
    const handleId = 'hnd_upg_0004';
    const storageRef = 'wstor_upg_0004';
    const workspaceId = 'ws_upg_0004';
    const threadId = 'th_upg_0004';
    const turnId = 'tu_upg_0004';
    const launchId = 'launch_upg_0004';
    const attemptId = 'attempt_upg_0004';
    const pkgId = 'pkg_upg_0004';

    // Populate each surviving NanoHost table and the two tables dropped by 0004.
    nh.prepare(
      `INSERT INTO nanohost_integration_identities (identity_id, deployment_id, status, created_at)
       VALUES (?, 'dep_1', 'active', ?)`
    ).run(targetId, NOW);
    nh.prepare(
      `INSERT INTO nanohost_runtime_targets (
         target_id, identity_id, deployment_id, connection_generation,
         predecessor_fenced, ready, fresh_empty, physical_epoch,
         receipt_store_id, observed_at, slot_count, lifecycle_state
       ) VALUES (?, ?, 'dep_1', 1, 1, 1, 1, ?, 'store_1', ?, 2, 'Online')`
    ).run(targetId, targetId, epoch, NOW);
    nh.prepare(
      `INSERT INTO nanohost_physical_epochs (
         deployment_id, runtime_target_id, physical_epoch, closed_up_to_generation
       ) VALUES ('dep_1', ?, ?, 1)`
    ).run(targetId, epoch);
    nh.prepare(
      `INSERT INTO nanohost_transport_tokens (
         token_id, token_hash, owner_nanohost_identity_id, token_type, scope,
         deployment_id, status, issued_at, expires_at, responsible_server_admin_actor_id,
         last_used_channel
       ) VALUES ('tok_1', ?, ?, 'nanohost-transport', 'gateway', 'dep_1', 'active', ?, ?, 'usr_admin',
         'used-entry')`
    ).run(digest, targetId, NOW, NOW);
    nh.prepare(
      `INSERT INTO sandbox_runtime_records (
         sandbox_runtime_id, runtime_target_id, origin_physical_epoch,
         sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key,
         image_digest, environment_class, max_open_sessions, max_harnesses, max_active_turns,
         lifecycle_state, health_state, drain_state, cleanup_state,
         created_at, updated_at, membership_revision
       ) VALUES (?, ?, ?, 'sbind_1', 'sibind_1', 'compat-v2:aaa', ?, 'default', 4, 2, 1,
                 'open', 'ready', 'accepting', 'clean', ?, ?, 1)`
    ).run(sandboxId, targetId, epoch, digest, NOW, NOW);
    nh.prepare(
      `INSERT INTO harness_instance_records (
         schema_version, harness_instance_id, sandbox_runtime_id, harness_binding_ref,
         harness_compatibility_key, runtime_family, adapter_id, adapter_version,
         protocol_version, capabilities_json, max_open_sessions, max_active_turns,
         open_session_count, active_turn_count, lifecycle_state, drain_state,
         next_sequence, operation_state, created_at, updated_at
       ) VALUES (1, ?, ?, 'hbind_1', 'hcompat_1', 'codex', 'codex', '1.0.0', 1, '{}', 2, 1, 1, 0,
                 'open', 'accepting', 1, 'idle', ?, ?)`
    ).run(harnessId, sandboxId, NOW, NOW);
    nh.prepare(
      `INSERT INTO harness_handles (
         schema_version, harness_handle_id, harness_instance_id, launch_id, workspace_id, thread_id,
         binding_compatibility_key, effective_setup_generation, native_handle_state,
         next_turn_sequence, cleanup_state, created_at, updated_at, image_digest
       ) VALUES (1, ?, ?, ?, ?, ?, 'bcompat_1', 1, 'open', 1, 'clean', ?, ?, ?)`
    ).run(handleId, harnessId, launchId, workspaceId, threadId, NOW, NOW, digest);
    nh.prepare(
      `INSERT INTO sandbox_participants (
         workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
         agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied, principal_id, role,
         sharing_group, exposure_digest, exposure_version, physical_group_id,
         original_launch_ref, launch_spec_digest, original_placement_ref, attempt_id,
         harness_handle_id, harness_instance_id, harness_sequence, state, schema_version
       ) VALUES (?, 1, ?, ?, 'sp_1', 'ag_1', ?, ?, 'run_1', 0, 'usr_1', 'worker',
                 'sharing-v1:token:aaa', ?, '2', 'pg_1', 'launchref_1', ?, 'placeref_1', ?,
                 ?, ?, 1, 'claimed', 1)`
    ).run(
      workspaceId,
      sandboxId,
      sandboxId,
      threadId,
      turnId,
      digest,
      digest,
      attemptId,
      handleId,
      harnessId
    );
    nh.prepare(
      `INSERT INTO worker_backend_sessions (
         attempt_id, workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
         backend_kind, deployment_id, backend_session_id, staging_directory_ref,
         workspace_handoff_state, state, created_at, updated_at, origin_physical_epoch
       ) VALUES (?, ?, ?, ?, ?, ?, 'openshell', 'dep_1', ?, 'stage_1', 'ready', 'open', ?, ?, ?)`
    ).run(attemptId, workspaceId, threadId, turnId, launchId, pkgId, sandboxId, NOW, NOW, epoch);
    nh.prepare(
      `INSERT INTO worker_control_records (
         workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
         operation, record_key, record_json, accepted_at
       ) VALUES (?, ?, ?, ?, ?, 'status', 'k1', '{}', ?)`
    ).run(workspaceId, threadId, turnId, launchId, pkgId, NOW);
    nh.prepare(
      `INSERT INTO worker_control_sequence_fingerprints (
         workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
         operation, sequence, fingerprint, accepted_at
       ) VALUES (?, ?, ?, ?, ?, 'status', 1, ?, ?)`
    ).run(workspaceId, threadId, turnId, launchId, pkgId, digest, NOW);
    nh.prepare(
      `INSERT INTO worker_image_settlements (
         request_id, operation, authored_artifact_id, authored_artifact_version,
         authored_content_digest, input_digest, outcome, image_digest, created_at
       ) VALUES (?, 'image.acquire', 'art_1', 1, ?, ?, 'success', ?, ?)`
    ).run(randomUUID(), digest, digest, digest, NOW);
    nh.prepare(
      `INSERT INTO worker_retirement_coverage (
         retirement_ref, member_key, physical_key, record_json, schema_version
       ) VALUES ('ret_1', 'original', 'phys_1', '{}', 1)`
    ).run();
    nh.prepare(
      `INSERT INTO worker_storage_bindings (
         storage_ref, runtime_target_id, deployment_id, workspace_id, scope_digest,
         layout_digest, platform_os, platform_architecture, owner_uid, owner_gid,
         working_directory, targets_json, revision, attachment_generation, state,
         created_at, updated_at
       ) VALUES (?, ?, 'dep_1', ?, ?, ?, 'linux', 'arm64', 1000, 1000, '/work', '[]', 1, 1, 'idle', ?, ?)`
    ).run(storageRef, targetId, workspaceId, digest, digest, NOW, NOW);
    nh.prepare(
      `INSERT INTO worker_storage_contributors (
         contributor_ref, storage_ref, attachment_generation, workspace_id,
         responsible_user_id, thread_id, purpose, work_slot_ref, created_at
       ) VALUES ('contrib_1', ?, 1, ?, 'usr_1', ?, 'work', 'slot_1', ?)`
    ).run(storageRef, workspaceId, threadId, NOW);
    nh.prepare(
      `INSERT INTO lifecycle_original_commits (
         original_key, owner_module, object_name, committed_state, intent_json,
         receipt_digest, committed_at
       ) VALUES ('orig_1', 'nanohost', 'Sandbox', 'Open', '{}', ?, ?)`
    ).run(digest, NOW);

    // Also populate the two dead tables that migration 0004 drops.
    nh.prepare(
      `INSERT INTO harness_handle_image_digests (harness_handle_id, image_digest, copied_at)
       VALUES (?, ?, ?)`
    ).run(handleId, digest, NOW);
    nh.prepare(
      `INSERT INTO worker_control_rejected_evidence (
         rejection_id, workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
         route, operation, error_code, http_status, message, rejected_at
       ) VALUES ('rej_1', ?, ?, ?, ?, ?, '/control', 'status', 'bad', 400, 'bad', ?)`
    ).run(workspaceId, threadId, turnId, launchId, pkgId, NOW);

    const remainingTables = [
      'harness_handles',
      'harness_instance_records',
      'lifecycle_original_commits',
      'nanohost_integration_identities',
      'nanohost_physical_epochs',
      'nanohost_runtime_targets',
      'nanohost_transport_tokens',
      'sandbox_participants',
      'sandbox_runtime_records',
      'worker_backend_sessions',
      'worker_control_records',
      'worker_control_sequence_fingerprints',
      'worker_image_settlements',
      'worker_retirement_coverage',
      'worker_storage_bindings',
      'worker_storage_contributors',
    ] as const;

    // Select the columns that must survive before the upgrade. Read every column after it.
    const retained: Partial<Record<(typeof remainingTables)[number], string>> = {
      harness_handles: `harness_handle_id, harness_instance_id, launch_id, workspace_id,
        thread_id, binding_compatibility_key, effective_setup_generation, native_handle_state,
        native_handle_digest, next_turn_sequence, cleanup_state, created_at,
        updated_at, image_digest, native_environment_json, native_environment_applied,
        schema_version`,
      harness_instance_records: `harness_instance_id, sandbox_runtime_id, harness_binding_ref, harness_compatibility_key,
        runtime_family, adapter_id, adapter_version, protocol_version,
        capabilities_json, max_open_sessions, max_active_turns, open_session_count,
        active_turn_count, lifecycle_state, drain_state, next_sequence,
        operation_state, operation_id, operation, result_json,
        result_fingerprint, created_at, updated_at, schema_version`,
      worker_backend_sessions: `attempt_id, workspace_id, thread_id, turn_id,
        launch_id, package_snapshot_id, backend_kind, deployment_id,
        backend_version, worker_image, placement, backend_session_id,
        staging_directory_ref, transient_provider_instance_id, workspace_handoff_state, state,
        physical_cleaned_at, created_at, updated_at, runtime_target_id,
        origin_physical_epoch, backend_lineage_json, sandbox_binding_ref, original_placement_json,
        worker_route_binding_json, schema_version`,
      lifecycle_original_commits: `original_key, owner_module, object_name, edge_id,
        request_id, committed_state, intent_json, receipt_digest,
        committed_at, acknowledged_at, expires_at`,
    };
    const beforeRows = Object.fromEntries(
      remainingTables.map((table) => [
        table,
        nh.prepare(`SELECT ${retained[table] ?? '*'} FROM ${table}`).all(),
      ])
    );
    for (const table of remainingTables) {
      expect(beforeRows[table]!.length, `expected seeded row in ${table}`).toBe(1);
    }
    nh.pragma('wal_checkpoint(TRUNCATE)');
    nh.close();
    const coreUpgradeDb = new Database(coreDbPath(dataRoot));
    try {
      recordNanoHostDatabase(coreUpgradeDb);
    } finally {
      coreUpgradeDb.close();
    }

    // Boot preparation applies the remaining journal in place.
    await prepareDatabases(dataRoot, {
      freshInitialization: false,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });

    // 0006 renames one column and keeps its value.
    beforeRows.nanohost_transport_tokens = beforeRows.nanohost_transport_tokens!.map((row) => {
      const { last_used_channel: last_used_entry, ...kept } = row as Record<string, unknown>;
      return { ...kept, last_used_entry };
    });
    // 0007 appends four nullable columns to worker_control_records while keeping every pre-upgrade column unchanged.
    beforeRows.worker_control_records = beforeRows.worker_control_records!.map((row) => ({
      ...(row as Record<string, unknown>),
      event_kind: null,
      observation_id: null,
      chunk_ordinal: null,
      terminal_outcome: null,
    }));

    const upgraded = new Database(nhPath, { readonly: true });
    try {
      const presentTables = upgraded
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .pluck()
        .all() as string[];
      expect(presentTables).not.toContain('harness_handle_image_digests');
      expect(presentTables).not.toContain('worker_control_rejected_evidence');

      for (const table of remainingTables) {
        expect(upgraded.prepare(`SELECT * FROM ${table}`).all(), table).toEqual(beforeRows[table]);
      }
    } finally {
      upgraded.close();
    }

    // Core serving check (nanoHostStoreDescriptor.requiredTables) admits the upgraded store.
    try {
      expect(await isNanoHostStorageAvailableOffMain(dataRoot)).toBe(true);
    } finally {
      await shutdownCoreStorageClient(dataRoot);
    }
  });
});

describe('Real Core operations run with owner-scope triggers in place (scope-moves-1224)', () => {
  it('creates a Workspace, records borderline lawful decisions and Vault use, creates a Light App, and restores over the existing Workspace', async () => {
    const { owner, administrator, dataRoot } = await seedTeam();
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    async function call(...args: Parameters<Core['call']>) {
      const until = Date.now() + 30_000;
      for (;;) {
        const reply = await core.call(...args);
        if (
          !['capacity-exceeded', 'workspace_frozen'].includes(reply.body?.code) ||
          Date.now() >= until
        )
          return reply;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    // 1. Real workspace.create writes control_workspaces before any Workspace audit/decision.
    const createReqId = randomUUID();
    const created = ok(
      await call(
        'workspace.create',
        { name: 'Scope Guards Workspace', requestId: createReqId },
        owner.session,
        createReqId
      )
    );
    const workspaceId = created.id as string;

    // 2. Real private conversation + kernel.apps.create + record creation (app_metadata before App audit_events).
    const privateThreadId = ok(
      await call(
        'thread.create',
        { workspaceId, name: 'Private conversation', visibility: 'private' },
        owner.session
      )
    ).id as string;

    const { operation, input } = await writeLightApp({ ...core, call }, workspaceId, owner);
    const beforeItems = ok(await call(operation, input, owner.session));
    expect(beforeItems.items).toHaveLength(1);

    // 3. Real backup + archive + restore over the existing Workspace with triggers active.
    const backup = { workspaceId, backupId: 'wsbak_01a29bf6-0000-7000-8000-000000000019' };
    expect(
      ok(
        await call(
          'workspace.backup-capture',
          { ...backup, purpose: 'backup' },
          administrator.session
        )
      ).disposition
    ).toBe('sealed');
    ok(
      await call(
        'kernel.records.create',
        { ...input, data: { note: 'After capture' } },
        owner.session
      )
    );
    expect(ok(await call(operation, input, owner.session)).items).toHaveLength(2);
    ok(await call('workspace.archive', { workspaceId }, owner.session));
    expect(
      ok(
        await call(
          'workspace.backup-restore',
          await reviewedRestore(core, workspaceId, backup.backupId, administrator.session),
          administrator.session
        )
      ).disposition
    ).toBe('restored');
    expect(ok(await call(operation, input, owner.session))).toEqual(beforeItems);

    await core.stop();

    // 4. Borderline lawful writes through real production writers (Core decision with Workspace reference,
    // Workspace private-conversation decision, and Worker using a shared Server secret with linked Core Audit).
    try {
      await recordProductPermissionDecision({
        coreDb: { dataRoot },
        decisionId: allocateEntityId('pd'),
        ownerScope: 'server',
        workspaceId,
        policyEngineVersion: 'test:v1',
        policySnapshotId: 'snap_1',
        subjectSummary: { kind: 'system', id: 'git-read-delegation' },
        action: 'git.read',
        resourceSummary: { kind: 'workspace', workspaceId },
        contextSummary: { reason: 'borderline-core-with-workspace-ref' },
        result: 'allow',
        reasonCode: 'allowed',
        enforcementPoint: 'server.git-read',
      });

      await recordProductPermissionDecision({
        workspaceDb: { scope: 'workspace', dataRoot, workspaceId },
        decisionId: allocateEntityId('pd'),
        ownerScope: 'workspace',
        workspaceId,
        policyEngineVersion: 'test:v1',
        policySnapshotId: 'snap_1',
        subjectSummary: { kind: 'user', id: owner.userId },
        action: 'thread.read',
        resourceSummary: { kind: 'thread', threadId: privateThreadId, visibility: 'private' },
        contextSummary: { reason: 'borderline-private-conversation-decision' },
        result: 'allow',
        reasonCode: 'allowed',
        enforcementPoint: 'workspace.thread',
      });

      const vaultReferenceId = allocateEntityId('vault');
      const linkedAudit = prepareAuditEvent({
        workspaceId,
        category: 'capability',
        action: 'vault.use',
        resource: `vault:${vaultReferenceId}`,
        outcome: 'succeeded',
        summary: 'Worker used shared Server secret.',
      });
      const useId = allocateEntityId('vu');
      await createVaultUseRecordOffMain(dataRoot, {
        useId,
        ownerScope: 'server',
        workspaceId: null,
        vaultReferenceId,
        materialVersion: 1,
        resolvingPath: 'grant',
        grantId: allocateEntityId('grant'),
        launchId: allocateEntityId('launch'),
        outcome: 'succeeded',
        auditEventId: linkedAudit.id,
        usedAt: NOW,
        audit: linkedAudit,
      });
      const coreDb = new Database(coreDbPath(dataRoot), { readonly: true });
      try {
        expect(
          coreDb
            .prepare(
              `SELECT u.use_id AS useId, a.workspace_id AS workspaceId, a.resource
               FROM vault_use_records u JOIN audit_events a ON a.audit_event_id = u.audit_event_id
               WHERE u.use_id = ?`
            )
            .get(useId)
        ).toEqual({ useId, workspaceId, resource: `vault:${vaultReferenceId}` });
      } finally {
        coreDb.close();
      }
    } finally {
      await shutdownCoreStorageClient(dataRoot);
    }

    // Confirm triggers are genuinely installed in the restored generation-2 Workspace DB.
    const restoredDb = new Database(
      workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 2),
      { readonly: true }
    );
    cleanupFns.push(() => restoredDb.close());
    const triggerNames = restoredDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
      .pluck()
      .all() as string[];
    expect(triggerNames).toContain('control_workspaces_single_owner_insert');
    expect(triggerNames).toContain('permission_decisions_workspace_owner_insert');
    expect(triggerNames).toContain('vault_use_records_workspace_owner_insert');
    expect(triggerNames).toContain('audit_events_workspace_owner_insert');
  }, 120_000);
});

describe('Server Knowledge store owner guards (scope-moves-1224)', () => {
  it('refuses foreign or absent-key notebook_admission_json on Server Knowledge audit_events while allowing server admissions and null', () => {
    const db = openMigratedServerKnowledgeMemoryDb();

    // Foreign, absent-key, and malformed notebook_admission_json rejected on INSERT.
    for (const [id, json] of [
      ['aud_sk_ws', JSON.stringify({ ownerScope: { kind: 'workspace', workspaceId: 'ws_1' } })],
      ['aud_sk_user', JSON.stringify({ ownerScope: { kind: 'user', userId: 'usr_1' } })],
      ['aud_sk_missing_kind', JSON.stringify({ ownerScope: {} })],
      ['aud_sk_missing_scope', JSON.stringify({})],
      ['aud_sk_invalid', '{not-json'],
    ] as const) {
      expect(() =>
        insertAuditEvent(db, {
          auditEventId: id,
          workspaceId: null,
          notebookAdmissionJson: json,
        })
      ).toThrow(/Server Knowledge audit_events/);
    }

    // Lawful server rows: null admission JSON and server notebook admission JSON.
    insertAuditEvent(db, {
      auditEventId: 'aud_sk_plain',
      workspaceId: null,
      notebookAdmissionJson: null,
    });
    insertAuditEvent(db, {
      auditEventId: 'aud_sk_server_nb',
      workspaceId: null,
      notebookAdmissionJson: JSON.stringify({ ownerScope: { kind: 'server' } }),
    });

    // Non-owner column update allowed; UPDATE of notebook_admission_json to foreign or absent key rejected.
    db.prepare(`UPDATE audit_events SET summary = 'updated' WHERE audit_event_id = ?`).run(
      'aud_sk_server_nb'
    );
    for (const json of [
      JSON.stringify({ ownerScope: { kind: 'workspace', workspaceId: 'ws_1' } }),
      JSON.stringify({ ownerScope: { kind: 'user', userId: 'usr_1' } }),
      JSON.stringify({}),
      '{not-json',
    ]) {
      expect(() =>
        db
          .prepare(`UPDATE audit_events SET notebook_admission_json = ? WHERE audit_event_id = ?`)
          .run(json, 'aud_sk_server_nb')
      ).toThrow(/Server Knowledge audit_events/);
    }
  });
});
