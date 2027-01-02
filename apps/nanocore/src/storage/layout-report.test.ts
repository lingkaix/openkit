import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { FileStorageAdmission } from '../files/file-admission.js';
import { openCoreDb, openUserDb, openWorkspaceDb } from './db.js';
import { createStorageLayoutReport } from './layout-report.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';

const dataRoots: string[] = [];

afterEach(() => {
  for (const dataRoot of dataRoots.splice(0)) {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

/**
 * Creates a temporary NanoCore data root for storage report tests.
 *
 * @returns Temporary data root path.
 */
function createDataRoot(): string {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-storage-report-'));
  dataRoots.push(dataRoot);
  return dataRoot;
}

describe('storage layout report', () => {
  it('T1 reports each current baseline only for its native owner without changing bytes', async () => {
    const root = createDataRoot();
    const core = openCoreDb(root);
    applyMigrations(core);
    const workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201';
    const workspace = openWorkspaceDb(root, workspaceId);
    try {
      applyScopedMigrations(workspace);
      const tables = workspace.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('control_executions', 'control_execution_steps', 'turn_feedback') ORDER BY name"
        )
        .all();
      expect(tables).toEqual([{ name: 'control_execution_steps' }, { name: 'control_executions' }]);
      const beforeCore = core.sqlite.serialize();
      const before = workspace.sqlite.serialize();
      const report = await createStorageLayoutReport(
        root,
        new FileStorageAdmission(root, () => 0n)
      );
      expect(report.workspaces).toHaveLength(1);
      expect(report.workspaces[0]?.workspaceId).toBe(workspaceId);
      expect(report.workspaces[0]?.workspaceDb.appliedMigrations).toEqual([
        'workspace_0000_baseline',
        'workspace_0001_scope_owner_guards_and_drop_unused',
        'workspace_0002_vault_use_stop_requested_at',
        'workspace_0003_permission_decision_evaluated_rules',
        'workspace_0004_vault_owner_records',
        'workspace_0005_vault_owner_values',
        'workspace_0006_drop_unused_fields',
        'workspace_0007_vault_use_open_stop_wish_idx',
        'workspace_0008_drop_old_vault_forms',
        'workspace_0009_channel_message_sources',
        'workspace_0010_vault_creation_request',
        'workspace_0011_goal_board_drop_plan_versions',
        'workspace_0012_policy_revisions',
        'workspace_0013_s3_storage_formats_and_lifetime',
        'workspace_0014_s2_runtime_config_spine',
        'workspace_0015_administration_tool_invocation',
        'workspace_0016_work_policy_grant_authority_occurrence',
        'workspace_0017_vault_session',
        'workspace_0018_vault_session_fields',
        'workspace_0019_drop_turn_feedback',
      ]);
      expect(report.serverDb.appliedMigrations).toEqual([
        'core_0000_baseline',
        'core_0001_scope_owner_guards',
        'core_0002_vault_use_stop_requested_at',
        'core_0003_permission_decision_evaluated_rules',
        'core_0004_vault_owner_records',
        'core_0005_vault_owner_values',
        'core_0006_drop_unused_fields',
        'core_0007_vault_use_open_stop_wish_idx',
        'core_0008_drop_old_vault_forms',
        'core_0009_drop_discord_and_notifications',
        'core_0010_rename_last_used_entry',
        'core_0011_vault_creation_request',
        'core_0012_vault_server_rotations',
        'core_0013_policy_revisions',
        'core_0014_s3_storage_formats_and_lifetime',
        'core_0015_s2_runtime_config_spine',
        'core_0016_policy_restore_narrowing',
        'core_0017_vault_session',
        'core_0018_vault_session_fields',
        'core_0019_drop_unused_token_run_subject',
        'core_0020_token_client_name',
      ]);
      expect(report.serverDb.appliedMigrations).not.toContain('workspace_0000_baseline');
      expect(report.serverDb.appliedMigrations).not.toContain(
        'workspace_0003_permission_decision_evaluated_rules'
      );
      expect(core.sqlite.serialize().equals(beforeCore)).toBe(true);
      expect(workspace.sqlite.serialize().equals(before)).toBe(true);
    } finally {
      workspace.sqlite.close();
      core.sqlite.close();
    }
  });

  it('reports target database ledgers', async () => {
    const dataRoot = createDataRoot();
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const userDb = openUserDb(dataRoot, 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b');
    const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');

    try {
      applyScopedMigrations(userDb);
      applyScopedMigrations(workspaceDb);

      const report = await createStorageLayoutReport(
        dataRoot,
        new FileStorageAdmission(dataRoot, () => 0n)
      );

      expect(report.serverDb.exists).toBe(true);
      expect(report.serverDb.appliedMigrations).toEqual([
        'core_0000_baseline',
        'core_0001_scope_owner_guards',
        'core_0002_vault_use_stop_requested_at',
        'core_0003_permission_decision_evaluated_rules',
        'core_0004_vault_owner_records',
        'core_0005_vault_owner_values',
        'core_0006_drop_unused_fields',
        'core_0007_vault_use_open_stop_wish_idx',
        'core_0008_drop_old_vault_forms',
        'core_0009_drop_discord_and_notifications',
        'core_0010_rename_last_used_entry',
        'core_0011_vault_creation_request',
        'core_0012_vault_server_rotations',
        'core_0013_policy_revisions',
        'core_0014_s3_storage_formats_and_lifetime',
        'core_0015_s2_runtime_config_spine',
        'core_0016_policy_restore_narrowing',
        'core_0017_vault_session',
        'core_0018_vault_session_fields',
        'core_0019_drop_unused_token_run_subject',
        'core_0020_token_client_name',
      ]);
      expect(report.users).toEqual(
        expect.arrayContaining([
          {
            userId: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
            userDb: expect.objectContaining({
              exists: true,
              appliedMigrations: [
                'user_0000_baseline',
                'user_0001_scope_owner_guards',
                'user_0002_permission_decision_evaluated_rules',
                'user_0003_vault_owner_records',
                'user_0004_vault_owner_values',
                'user_0005_drop_unused_fields',
                'user_0006_vault_use_open_stop_wish_idx',
                'user_0007_drop_old_vault_forms',
                'user_0008_vault_creation_request',
                'user_0009_s3_storage_formats_and_lifetime',
                'user_0010_s2_runtime_config_spine',
                'user_0011_vault_session',
                'user_0012_vault_session_fields',
              ],
            }),
          },
        ])
      );
      expect(report.users.every((user) => !Object.hasOwn(user, 'workspaces'))).toBe(true);
      expect(report.workspaces).toEqual([
        {
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
          workspaceDb: expect.objectContaining({
            exists: true,
            appliedMigrations: [
              'workspace_0000_baseline',
              'workspace_0001_scope_owner_guards_and_drop_unused',
              'workspace_0002_vault_use_stop_requested_at',
              'workspace_0003_permission_decision_evaluated_rules',
              'workspace_0004_vault_owner_records',
              'workspace_0005_vault_owner_values',
              'workspace_0006_drop_unused_fields',
              'workspace_0007_vault_use_open_stop_wish_idx',
              'workspace_0008_drop_old_vault_forms',
              'workspace_0009_channel_message_sources',
              'workspace_0010_vault_creation_request',
              'workspace_0011_goal_board_drop_plan_versions',
              'workspace_0012_policy_revisions',
              'workspace_0013_s3_storage_formats_and_lifetime',
              'workspace_0014_s2_runtime_config_spine',
              'workspace_0015_administration_tool_invocation',
              'workspace_0016_work_policy_grant_authority_occurrence',
              'workspace_0017_vault_session',
              'workspace_0018_vault_session_fields',
              'workspace_0019_drop_turn_feedback',
            ],
          }),
          indexesDir: expect.objectContaining({ exists: true, entryCount: 0 }),
        },
      ]);
    } finally {
      workspaceDb.sqlite.close();
      userDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it('reports quarantined storage files for operator inspection', async () => {
    const dataRoot = createDataRoot();
    mkdirSync(join(dataRoot, 'server', 'quarantine'), { recursive: true });
    mkdirSync(join(dataRoot, 'users', 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b', 'quarantine'), {
      recursive: true,
    });
    mkdirSync(
      join(dataRoot, 'workspaces', 'ws_00000000-0000-73c3-900f-8d310e4ba201', 'quarantine'),
      { recursive: true }
    );
    writeFileSync(join(dataRoot, 'server', 'quarantine', '1-core.sqlite'), 'server');
    writeFileSync(
      join(
        dataRoot,
        'users',
        'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
        'quarantine',
        '2-user.sqlite'
      ),
      'user'
    );
    writeFileSync(
      join(
        dataRoot,
        'workspaces',
        'ws_00000000-0000-73c3-900f-8d310e4ba201',
        'quarantine',
        '3-workspace.sqlite'
      ),
      'workspace'
    );

    const report = await createStorageLayoutReport(
      dataRoot,
      new FileStorageAdmission(dataRoot, () => 0n)
    );

    expect(report.quarantineEntries).toEqual([
      {
        bytes: 6,
        path: 'server/quarantine/1-core.sqlite',
        scope: 'server',
      },
      {
        bytes: 4,
        path: 'users/usr_00000000-0000-7e68-8ab1-8dcac1be1b5b/quarantine/2-user.sqlite',
        scope: 'user',
        userId: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
      },
      {
        bytes: 9,
        path: 'workspaces/ws_00000000-0000-73c3-900f-8d310e4ba201/quarantine/3-workspace.sqlite',
        scope: 'workspace',
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
      },
    ]);
  });
});
