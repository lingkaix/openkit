import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { formatBootFailureMessage, runBootPhases } from '../bootstrap/phases.js';
import { BootConfigError } from '../config/mode';
import { testEntityId } from '../test-support/entity-ids.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  acceptWorkspaceInvitation,
  resolveWorkspaceMembershipRelation,
} from '../workspace-sharing.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, openUserDb, openWorkspaceDb } from './db';
import { coreDbPath, workspaceDbPath } from './fs-layout';
import {
  applyMigrations,
  applyNativeScopeMigrations,
  applyScopedMigrations,
  applyServerOwnerJournal,
  assertPortableNativeLedger,
  listAppliedMigrationIds,
  listAppliedNativeMigrationIds,
  type StorageMigrationScope,
} from './migrate';

const CORE_TABLES = [
  '__drizzle_migrations',
  'account',
  'audit_events',
  'control_execution_steps',
  'control_executions',
  'host_desired_objects',
  'host_desired_revisions',
  'host_native_handoff_outbox',
  'host_object_blobs',
  'idempotency_requests',
  'openkit_access_tokens',
  'permission_decisions',
  'receipt_prune_horizon',
  'scheduler_admission_entries',
  'scheduler_execution_attempts',
  'server_settings',
  'session',
  'users',
  'vault_grants',
  'vault_injection_plans',
  'vault_injection_receipts',
  'vault_references',
  'vault_use_records',
  'verification',
  'workspace_registry',
];

const WORKSPACE_TABLES = [
  '__drizzle_migrations',
  'artifact_reviews',
  'artifact_version_heads', // SUP-GROK18-CLASS-1212: the Workspace History CAS record.
  'audit_events',
  'backend_workspace_handles',
  'capability_calls',
  'control_execution_steps',
  'control_executions',
  'control_product_entries',
  'control_threads',
  'control_turns',
  'control_work_observations',
  'control_workspaces',
  'evaluation_candidate_sets',
  'evidence_bundles',
  'generative_presentations',
  'goal_card_tasks',
  'goal_cards',
  'goal_plan_versions',
  'goals',
  'idempotency_requests',
  'knowledge_notebook_heads',
  'knowledge_notebook_proposals',
  'lifecycle_original_commits',
  'mcp_tool_schema_snapshots',
  'pending_requests',
  'permission_decisions',
  'receipt_prune_horizon',
  'recurring_occurrences',
  'recurring_schedules',
  'resolved_agent_setups',
  'runtime_evidence',
  'staged_workspace_reviews',
  'thread_material_bindings',
  'usage_records',
  'vault_grants',
  'vault_references',
  'vault_use_records',
  'worker_output_manifests',
  'worker_turn_checkpoints',
  'workspace_apply_plans',
  'workspace_apply_results',
  'workspace_capture_records',
  'workspace_change_sets',
  'workspace_filesystem_staging_roots',
  'workspace_input_snapshots',
  'workspace_invitations',
  'workspace_material_revisions',
  'workspace_materialization_records',
  'workspace_materials',
  'workspace_members',
  'workspace_quarantine_records',
  'workspace_reconciliation_records',
  'workspace_snapshot_collections',
  'workspace_snapshot_cursors',
  'workspace_work_inputs',
];

/**
 * Creates an isolated data root for database setup tests.
 *
 * @returns Absolute temporary data-root path.
 */
function createDataRoot(): string {
  return mkdtempSync(join(tmpdir(), 'openkit-migrate-'));
}

/**
 * Recursively lists repository source files under one directory.
 *
 * @param root Root directory to scan.
 * @returns Absolute file paths.
 */
function listSourceFiles(root: string): string[] {
  const entries = readdirSync(root, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const path = join(root, entry.name);

    if (entry.isDirectory()) {
      files.push(...listSourceFiles(path));
      continue;
    }

    if (entry.isFile() && path.endsWith('.ts')) {
      files.push(path);
    }
  }

  return files;
}

/**
 * Lists non-SQLite-internal table names in stable order.
 *
 * @param db Database wrapper with a raw SQLite connection.
 * @returns Table names.
 */
function listTableNames(db: { sqlite: { prepare: (sql: string) => { all: () => unknown[] } } }) {
  return db.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => (row as { name: string }).name)
    .sort();
}

/**
 * Lists applied native migration ids for one scope.
 *
 * @param db Database wrapper with a raw SQLite connection.
 * @param scope Journal scope.
 * @param migrationsFolder Optional explicit journal folder.
 * @returns Applied setup ids.
 */
function listMigrationIds(
  db: { sqlite: Database.Database },
  scope: StorageMigrationScope,
  migrationsFolder?: string
) {
  return listAppliedNativeMigrationIds(db.sqlite, scope, migrationsFolder);
}

/**
 * Lists column names for one table.
 *
 * @param db Database wrapper with a raw SQLite connection.
 * @param tableName Table to inspect.
 * @returns Column names.
 */
function listColumnNames(
  db: { sqlite: { prepare: (sql: string) => { all: () => unknown[] } } },
  tableName: string
) {
  return db.sqlite
    .prepare(`PRAGMA table_info(${tableName})`)
    .all()
    .map((row) => (row as { name: string }).name);
}

// Raw baseline setup creates current schema, not admitted Knowledge authority.
// Real initial Notebook and native publication remain covered through their public owners.
describe('database setup', () => {
  it('T1 applies the real Workspace journal exactly once and preserves native bytes on repeat', () => {
    const root = createDataRoot();
    const db = openWorkspaceDb(root, testEntityId('ws', 'journal-migration-workspace'));
    try {
      applyScopedMigrations(db);
      const tables = listTableNames(db).filter((name) =>
        ['control_execution_steps', 'control_executions'].includes(name)
      );
      expect(tables).toEqual(['control_execution_steps', 'control_executions']);
      expect(listMigrationIds(db, 'workspace')).toEqual([
        'workspace_0000_baseline',
        'workspace_0001_external_agent_requester_kind',
      ]);
      const ledger = db.sqlite.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all();
      const before = db.sqlite.serialize();
      applyScopedMigrations(db);
      expect(db.sqlite.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all()).toEqual(
        ledger
      );
      expect(db.sqlite.serialize().equals(before)).toBe(true);
      expect(db.sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(db.sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['core', 'workspace', 'user', 'app'] as const)(
    'requires an explicit Audit and Policy retained version in a fresh %s database',
    (scope) => {
      const sqlite = new Database(':memory:');
      try {
        applyNativeScopeMigrations(sqlite, scope);
        const tables =
          scope === 'core' || scope === 'workspace'
            ? ['audit_events', 'permission_decisions']
            : ['audit_events'];
        for (const table of tables) {
          const columns = sqlite.pragma(`table_info(${table})`) as Array<{
            name: string;
            notnull: number;
            dflt_value: unknown;
          }>;
          expect(columns.find(({ name }) => name === 'schema_version')).toMatchObject({
            notnull: 1,
            dflt_value: null,
          });
        }
        // A reset-format row must carry its writer's version; SQL cannot infer it.
        expect(() =>
          sqlite
            .prepare(
              `INSERT INTO audit_events (audit_event_id, category, action, outcome, severity, summary, created_at, occurred_at)
           VALUES ('unversioned-fixture', 'system', 'test', 'succeeded', 'info', 'test', 'now', 'now')`
            )
            .run()
        ).toThrow(/schema_version/);
      } finally {
        sqlite.close();
      }
    }
  );

  it('applies the Core setup idempotently', () => {
    const dataRoot = createDataRoot();
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const beforeTables = listTableNames(coreDb);
      applyMigrations(coreDb);

      expect(
        readdirSync(join(process.cwd(), 'drizzle', 'core')).filter((name) => name.endsWith('.sql'))
      ).toEqual(['0000_baseline.sql']);
      expect(
        ['app', 'core', 'user', 'workspace'].every((scope) =>
          existsSync(join(process.cwd(), 'drizzle', scope, 'meta', '_journal.json'))
        )
      ).toBe(true);
      expect(listAppliedMigrationIds(coreDb)).toEqual(['core_0000_baseline']);
      // Current private Login slots remain optional; absence never infers a Login.
      const loginColumns = coreDb.sqlite.pragma('table_info(vault_references)') as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: unknown;
        pk: number;
      }>;
      for (const [name, type] of [
        ['login_provider', 'TEXT'],
        ['login_account_id', 'TEXT'],
        ['login_quarantined', 'INTEGER'],
        ['login_observations_json', 'TEXT'],
        ['credential_writer_json', 'TEXT'],
      ]) {
        expect(loginColumns.find((column) => column.name === name)).toMatchObject({
          type,
          notnull: 0,
          dflt_value: null,
          pk: 0,
        });
      }
      expect(listTableNames(coreDb)).toEqual(beforeTables);
      for (const moved of [
        'capability_calls',
        'control_product_entries',
        'control_threads',
        'control_turns',
        'control_work_observations',
        'discord_account_bindings',
        'discord_pairing_challenges',
        'discord_disclosures',
        'evidence_bundles',
        'notification_attention',
        'notification_delivery_attempts',
        'usage_records',
      ]) {
        expect(beforeTables).not.toContain(moved);
      }
      expect(beforeTables).toEqual([...CORE_TABLES].sort());
      for (const retired of [
        'scheduler_capacity_records',
        'scheduler_placement_plans',
        'scheduler_session_leases',
        'scheduler_worker_pools',
        'scheduler_supply_refresh_declarations',
      ])
        expect(listTableNames(coreDb)).not.toContain(retired);
      expect(listColumnNames(coreDb, 'users')).toEqual([
        'id',
        'display_name',
        'email',
        'email_verified',
        'image',
        'created_at',
        'updated_at',
        'kind',
        'last_seen_at',
        'status',
        'disabled_at',
        'personal_workspace_id',
      ]);
      expect(listColumnNames(coreDb, 'audit_events')).toEqual(
        expect.arrayContaining([
          'actor_json',
          'subject_json',
          'resource_revision',
          'notebook_admission_json',
        ])
      );
      expect(listColumnNames(coreDb, 'idempotency_requests')).toEqual([
        'request_key',
        'command_name',
        'request_id',
        'scope_json',
        'input_hash',
        'response_kind',
        'response_id',
        'response_json',
        'created_at',
        'expires_at',
        'acknowledged_at',
        'receipt_seq',
        'schema_version',
      ]);
      expect(listColumnNames(coreDb, 'workspace_registry')).toEqual([
        'workspace_id',
        'owner_user_id',
        'status',
        'lifecycle_state',
        'active_db_generation',
        'delete_after',
        'revision',
        'created_at',
        'updated_at',
      ]);
      expect(listColumnNames(coreDb, 'openkit_access_tokens')).toEqual([
        'token_id',
        'token_hash',
        'owner_user_id',
        'scope',
        'workspace_ids_json',
        'status',
        'issued_at',
        'expires_at',
        'revoked_at',
        'predecessor_token_id',
        'rotated_grace_expires_at',
        'last_used_at',
        'last_used_channel',
        'last_used_source',
        'schema_version',
        'issuer_ref_json',
        'principal_ref_json',
        'run_subject_json',
      ]);
      const attemptColumns = listColumnNames(coreDb, 'scheduler_execution_attempts');
      expect(attemptColumns).toEqual(expect.arrayContaining(['attempt_id', 'turn_id', 'phase']));
      expect(attemptColumns).not.toEqual(
        expect.arrayContaining(['worker_control_token', 'worker_inference_token'])
      );
      expect(listColumnNames(coreDb, 'scheduler_admission_entries')).toEqual(
        expect.arrayContaining([
          'queue_entry_id',
          'request_id',
          'trigger_actor_json',
          'server_admin_token_id',
          'workspace_id',
          'thread_id',
          'turn_id',
          'input_id',
          'input_digest',
          'worker_storage_choice_json',
          'requested_agent_id',
          'status',
        ])
      );
      expect(listColumnNames(coreDb, 'scheduler_admission_entries')).not.toContain('turn_input');
      expect(listTableNames(coreDb)).not.toContain('workspace_repository_resources');
      expect(coreDbPath(dataRoot)).toMatch(/server\/db\/core\.sqlite$/);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('keeps the moved columns and backend projection on the shipped NanoHost journal', () => {
    const sqlite = new Database(':memory:');
    try {
      applyServerOwnerJournal(sqlite, 'nanohost', () => new Database(':memory:'));
      expect(listColumnNames({ sqlite }, 'sandbox_runtime_records')).not.toContain(
        'pinned_goal_id'
      );
      expect(listColumnNames({ sqlite }, 'worker_storage_bindings')).toEqual([
        'storage_ref',
        'runtime_target_id',
        'deployment_id',
        'workspace_id',
        'scope_digest',
        'layout_digest',
        'layout_family',
        'layout_version',
        'platform_os',
        'platform_architecture',
        'owner_uid',
        'owner_gid',
        'working_directory',
        'targets_json',
        'revision',
        'attachment_generation',
        'state',
        'current_work_slot_ref',
        'current_sandbox_binding_ref',
        'created_at',
        'updated_at',
        'purged_at',
        'schema_version',
        'writer_hold', // D13/V3: unresolved proof is a writer hold, not terminal loss.
        'delete_request_id', // V5/V7/V8: keep the original delete and its bounded deadline.
        'delete_deadline_at',
        'host_store_id', // V7 requires the original Volume's pinned Host store.
        'delete_loss_reason', // V8 retains why absence could not be proved.
      ]);
      expect(listColumnNames({ sqlite }, 'nanohost_transport_tokens')).toEqual([
        'token_id',
        'token_hash',
        'owner_nanohost_identity_id',
        'token_type',
        'scope',
        'deployment_id',
        'status',
        'issued_at',
        'expires_at',
        'revoked_at',
        'predecessor_token_id',
        'rotation_overlap_expires_at',
        'responsible_server_admin_actor_id',
        'last_used_at',
        'last_used_channel',
        'last_used_source',
      ]);
      expect(listColumnNames({ sqlite }, 'nanohost_integration_identities')).toEqual([
        'identity_id',
        'deployment_id',
        'status',
        'created_at',
        'decommissioned_at',
      ]);
      expect(listColumnNames({ sqlite }, 'nanohost_runtime_targets')).toEqual([
        'target_id',
        'identity_id',
        'deployment_id',
        'connection_generation',
        'predecessor_fenced',
        'ready',
        'fresh_empty',
        'physical_epoch',
        'receipt_store_id',
        'observed_at',
        'slot_count',
        'last_fresh_ready_at',
        'vault_epoch_fence_json',
        'lifecycle_state', // H1/H2: Core boot can preserve Online without readiness.
        'reattach_pending',
      ]);
      expect(listColumnNames({ sqlite }, 'sandbox_runtime_records')).toEqual([
        'sandbox_runtime_id',
        'runtime_target_id',
        'origin_physical_epoch',
        'sandbox_binding_ref',
        'sandbox_integration_binding_ref',
        'sandbox_compatibility_key',
        'image_digest',
        'environment_class',
        'max_open_sessions',
        'max_harnesses',
        'max_active_turns',
        'lifecycle_state',
        'health_state',
        'drain_state',
        'cleanup_state',
        'created_at',
        'updated_at',
        'create_request_id', // P2/S1-S3: preserve the original Create and allocation deadline.
        'alloc_deadline_at',
        'stop_request_id',
        'stop_deadline_at',
        'first_send_state',
        'membership_revision',
        'whole_retirement_pinned',
        'adoption_boot_id',
        'adoption_membership_revision',
        'delete_repeat_count',
        'delete_next_repeat_at',
        'idle_expires_at',
      ]);
      expect(listColumnNames({ sqlite }, 'harness_instance_records')).toEqual([
        'harness_instance_id',
        'sandbox_runtime_id',
        'harness_binding_ref',
        'harness_compatibility_key',
        'runtime_family',
        'adapter_id',
        'adapter_version',
        'protocol_version',
        'capabilities_json',
        'max_open_sessions',
        'max_active_turns',
        'open_session_count',
        'active_turn_count',
        'lifecycle_state',
        'drain_state',
        'next_sequence',
        'operation_state',
        'operation_id',
        'operation_sequence',
        'operation',
        'command_body_json',
        'command_fingerprint',
        'result_json',
        'result_fingerprint',
        'created_at',
        'updated_at',
        'schema_version',
      ]);
      expect(listColumnNames({ sqlite }, 'harness_handles')).toEqual([
        'harness_handle_id',
        'harness_instance_id',
        'launch_id',
        'workspace_id',
        'thread_id',
        'binding_compatibility_key',
        'effective_setup_generation',
        'native_handle_state',
        'native_handle_digest',
        'next_turn_sequence',
        'cleanup_state',
        'created_at',
        'updated_at',
        'image_digest',
        'native_environment_json',
        'native_environment_applied',
        'inference_loopback_credential_digest',
        'capability_loopback_credential_digest',
        'runtime_env_check_versions_json',
        'schema_version',
      ]);
      expect(listColumnNames({ sqlite }, 'harness_handle_image_digests')).toEqual([
        'harness_handle_id',
        'image_digest',
        'copied_at',
      ]);
      expect(listColumnNames({ sqlite }, 'worker_backend_sessions')).toEqual([
        'attempt_id',
        'workspace_id',
        'thread_id',
        'turn_id',
        'launch_id',
        'package_snapshot_id',
        'backend_kind',
        'deployment_id',
        'backend_version',
        'worker_image',
        'placement',
        'backend_session_id',
        'staging_directory_ref',
        'transient_provider_instance_id',
        'workspace_handoff_state',
        'state',
        'physical_cleaned_at',
        'created_at',
        'updated_at',
        'runtime_target_id',
        'origin_physical_epoch',
        'backend_lineage_json',
        'sandbox_binding_ref',
        'original_placement_json', // S5-ORIGINAL-CENSUS pins the original Create lineage.
        'worker_route_binding_json',
        'worker_recovery_json',
        'schema_version',
      ]);
      const backendProjectionColumns = sqlite
        .prepare('PRAGMA table_info(worker_backend_sessions)')
        .all() as Array<{ name: string; notnull: 0 | 1 }>;
      expect(
        Object.fromEntries(
          backendProjectionColumns
            .filter(({ name }) =>
              [
                'runtime_target_id',
                'backend_lineage_json',
                'sandbox_binding_ref',
                'worker_image',
                'placement',
              ].includes(name)
            )
            .map(({ name, notnull }) => [name, notnull === 0])
        )
      ).toEqual({
        backend_lineage_json: true,
        placement: true,
        runtime_target_id: true,
        sandbox_binding_ref: true,
        worker_image: true,
      });
      expect(
        backendProjectionColumns.find(({ name }) => name === 'origin_physical_epoch')?.notnull
      ).toBe(1);
      sqlite
        .prepare(
          `INSERT INTO worker_backend_sessions (
             attempt_id, workspace_id, thread_id, turn_id, launch_id,
             package_snapshot_id, backend_kind, deployment_id, backend_version,
             worker_image, placement,
             backend_session_id, origin_physical_epoch, staging_directory_ref, transient_provider_instance_id,
             workspace_handoff_state, state, created_at, updated_at
           ) VALUES (
             'lease-setup-writer', 'ws-setup-writer', 'thread-setup-writer',
             'turn-setup-writer', 'session-setup-writer', 'aepsnap-setup-writer',
             'openshell', 'deployment-setup-writer', '0.0.80',
             'openkit/worker:test', 'local',
             'sandbox-setup-writer', ?, 'server/runtime/setup-writer', NULL,
             'pending', 'materializing',
             '2026-08-10T00:00:00.000Z', '2026-08-10T00:00:00.000Z'
           )`
        )
        .run('a'.repeat(64));
      expect(
        sqlite
          .prepare(
            `SELECT runtime_target_id AS runtimeTargetId,
                    backend_lineage_json AS backendLineageJson,
                    sandbox_binding_ref AS sandboxBindingRef
             FROM worker_backend_sessions
             WHERE attempt_id = 'lease-setup-writer'`
          )
          .get()
      ).toEqual({
        backendLineageJson: null,
        runtimeTargetId: null,
        sandboxBindingRef: null,
      });
    } finally {
      sqlite.close();
    }
  });

  it('applies the User and Workspace setup sections idempotently', () => {
    const dataRoot = createDataRoot();
    const userDb = openUserDb(dataRoot, 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b');
    const workspaceDb = openWorkspaceDb(dataRoot, testEntityId('ws', 'workspace_1'));

    try {
      applyScopedMigrations(userDb);
      const userAuditSchema = userDb.sqlite
        .prepare(
          "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'audit_events' ORDER BY type, name"
        )
        .all();
      applyScopedMigrations(userDb);
      applyScopedMigrations(workspaceDb);
      applyScopedMigrations(workspaceDb);
      expect(listColumnNames(workspaceDb, 'workspace_members')).toEqual([
        'workspace_id',
        'user_id',
        'status',
        'invitation_id',
        'joined_at',
        'removed_at',
        'revision',
        'created_at',
        'updated_at',
      ]);
      expect(listColumnNames(workspaceDb, 'workspace_invitations')).toEqual([
        'invitation_id',
        'workspace_id',
        'invitee_user_id',
        'inviter_user_id',
        'code_digest',
        'status',
        'expires_at',
        'accepted_at',
        'declined_at',
        'revoked_at',
        'revision',
        'created_at',
        'updated_at',
      ]);

      expect(listMigrationIds(userDb, 'user')).toEqual(['user_0000_baseline']);
      expect(listTableNames(userDb)).toEqual([
        '__drizzle_migrations',
        'audit_events',
        'idempotency_requests',
        'permission_decisions',
        'receipt_prune_horizon',
        'thread_read_receipts',
        'vault_grants',
        'vault_references',
      ]);
      // The additive User family retains the existing Audit home and idempotent schema.
      expect(
        userDb.sqlite
          .prepare(
            "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'audit_events' ORDER BY type, name"
          )
          .all()
      ).toEqual(userAuditSchema);
      expect(listColumnNames(userDb, 'permission_decisions')).toEqual([
        'decision_id',
        'schema_version',
        'owner_scope',
        'workspace_id',
        'policy_engine_version',
        'policy_snapshot_id',
        'subject_summary_json',
        'action',
        'resource_summary_json',
        'context_summary_json',
        'result',
        'reason_code',
        'enforcement_point',
        'mediation_json',
        'required_approval_kind',
        'approval_id',
        'audit_event_id',
        'created_at',
      ]);
      const userDecisionColumns = userDb.sqlite.pragma(
        'table_info(permission_decisions)'
      ) as Array<{
        name: string;
        notnull: number;
        dflt_value: unknown;
      }>;
      expect(userDecisionColumns.find(({ name }) => name === 'schema_version')).toMatchObject({
        notnull: 1,
        dflt_value: null,
      });
      const userDecisionIndexes = userDb.sqlite.pragma(
        'index_list(permission_decisions)'
      ) as Array<{
        name: string;
        unique: number;
        partial: number;
        origin: string;
      }>;
      expect(
        userDecisionIndexes
          .filter(({ origin }) => origin === 'c')
          .map(({ name, unique, partial }) => ({ name, unique, partial }))
          .sort((left, right) => (left.name < right.name ? -1 : 1))
      ).toEqual([
        { name: 'permission_decisions_enforcement_idx', unique: 0, partial: 0 },
        { name: 'permission_decisions_owner_idx', unique: 0, partial: 0 },
        { name: 'permission_decisions_terminal_approval_idx', unique: 1, partial: 1 },
      ]);
      expect(userDb.sqlite.pragma('index_info(permission_decisions_owner_idx)')).toMatchObject([
        { name: 'owner_scope' },
        { name: 'workspace_id' },
        { name: 'created_at' },
      ]);
      expect(
        userDb.sqlite.pragma('index_info(permission_decisions_enforcement_idx)')
      ).toMatchObject([{ name: 'enforcement_point' }, { name: 'created_at' }]);
      // Schema-owner insertion proves the partial User terminal index, without an effect or approval grant.
      const insertUserDecision = userDb.sqlite.prepare(`INSERT INTO permission_decisions (
        decision_id, schema_version, owner_scope, policy_engine_version, policy_snapshot_id,
        subject_summary_json, action, resource_summary_json, context_summary_json, result,
        reason_code, enforcement_point, required_approval_kind, approval_id, created_at
      ) VALUES (?, 1, 'user', 'fixture:v1', 'fixture', '{}', 'vault.use', '{}', '{}', ?,
        'fixture', 'vault.binding-replace@decide', 'permission', ?, '2026-10-18T00:00:00Z')`);
      insertUserDecision.run(
        testEntityId('pd', 'user-schema-pending'),
        'require_approval',
        'schema-approval'
      );
      insertUserDecision.run(testEntityId('pd', 'user-schema-allow'), 'allow', 'schema-approval');
      expect(() =>
        insertUserDecision.run(testEntityId('pd', 'user-schema-deny'), 'deny', 'schema-approval')
      ).toThrow(/UNIQUE/);
      expect(() =>
        insertUserDecision.run(
          testEntityId('pd', 'user-schema-other'),
          'allow',
          'other-schema-approval'
        )
      ).not.toThrow();
      expect(listMigrationIds(workspaceDb, 'workspace')).toEqual([
        'workspace_0000_baseline',
        'workspace_0001_external_agent_requester_kind',
      ]);
      expect(listTableNames(workspaceDb)).toEqual(WORKSPACE_TABLES);
      // These are present-schema defaults, independent of the retired Review and usage upgrades.
      expect(workspaceDb.sqlite.pragma('table_info(artifact_reviews)')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'range_feedback', notnull: 0, dflt_value: null }),
          expect.objectContaining({ name: 'schema_version', notnull: 1, dflt_value: '1' }),
          expect.objectContaining({ name: 'judgements', notnull: 1, dflt_value: "'[]'" }),
        ])
      );
      expect(workspaceDb.sqlite.pragma('table_info(usage_records)')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'provider_model', notnull: 0, dflt_value: null }),
        ])
      );
      const idempotencyRequestColumns = [
        'request_key',
        'command_name',
        'request_id',
        'scope_json',
        'input_hash',
        'response_kind',
        'response_id',
        'response_json',
        'created_at',
        'expires_at',
        'acknowledged_at',
        'receipt_seq',
        'schema_version',
      ];
      expect(listColumnNames(userDb, 'idempotency_requests')).toEqual(idempotencyRequestColumns);
      expect(listColumnNames(workspaceDb, 'idempotency_requests')).toEqual(
        idempotencyRequestColumns
      );
      expect(listColumnNames(workspaceDb, 'capability_calls')).toEqual([
        'call_id',
        'workspace_id',
        'thread_id',
        'turn_id',
        'item_id',
        'agent_id',
        'launch_id',
        'request_id',
        'source_ids_json',
        'capability_id',
        'family',
        'operation',
        'status',
        'summary',
        'provider_ref',
        'service_ref',
        'redaction_class',
        'error_code',
        'started_at',
        'completed_at',
        'package_snapshot_id',
        'schema_snapshot_id',
        'runtime_origin_ref',
        'runtime_cache_lineage_ref',
        'system_prompt_digest',
        'extensions_json',
        'schema_version',
      ]);
      expect(listColumnNames(workspaceDb, 'usage_records')).toEqual([
        'usage_id',
        'workspace_id',
        'thread_id',
        'turn_id',
        'item_id',
        'capability_call_id',
        'request_id',
        'agent_id',
        'launch_id',
        'source_ids_json',
        'category',
        'unit',
        'quantity',
        'model_id',
        'provider_ref',
        'source',
        'recorded_at',
        'responsible_user_id',
        'schema_version',
        'provider_model',
      ]);
      expect(listColumnNames(workspaceDb, 'goal_review_records')).toEqual([]);
      expect(listColumnNames(workspaceDb, 'workspace_repository_resources')).toEqual([]);
      expect(listColumnNames(workspaceDb, 'worker_turn_checkpoints')).toEqual([
        'checkpoint_id',
        'workspace_id',
        'thread_id',
        'turn_id',
        'goal_id',
        'task_id',
        'request_id',
        'request_input_hash',
        'stage',
        'iteration',
        'worker_session_id',
        'context_digest',
        'stop_reason',
        'diagnostics_summary',
        'replay_instruction',
        'created_at',
        'updated_at',
      ]);
      expect(listTableNames(workspaceDb)).not.toContain('session');
      expect(workspaceDbPath(dataRoot, 'workspace_1')).toMatch(
        /workspaces\/workspace_1\/db\/ws_workspace_1\.gen_1\.sqlite$/
      );
    } finally {
      workspaceDb.sqlite.close();
      userDb.sqlite.close();
    }
  });

  it('links access-token owners to canonical users', () => {
    const dataRoot = createDataRoot();
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);

      const foreignKeys = coreDb.sqlite
        .prepare('PRAGMA foreign_key_list(openkit_access_tokens)')
        .all() as Array<{ from: string; on_delete: string; table: string; to: string }>;

      expect(foreignKeys).toContainEqual(
        expect.objectContaining({
          from: 'owner_user_id',
          on_delete: 'CASCADE',
          table: 'users',
          to: 'id',
        })
      );
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each([['workspace_registry', 'owner_user_id']] as const)(
    'restricts user deletion through %s.%s',
    (tableName, columnName) => {
      const dataRoot = createDataRoot();
      const coreDb = openCoreDb(dataRoot);

      try {
        applyMigrations(coreDb);

        const foreignKeys = coreDb.sqlite
          .prepare(`PRAGMA foreign_key_list(${tableName})`)
          .all() as Array<{
          from: string;
          on_delete: string;
          table: string;
          to: string;
        }>;

        expect(foreignKeys).toContainEqual(
          expect.objectContaining({
            from: columnName,
            on_delete: 'RESTRICT',
            table: 'users',
            to: 'id',
          })
        );
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('keeps member user validity in Identity, not a cross-file foreign key', () => {
    const dataRoot = createDataRoot();
    const coreDb = openCoreDb(dataRoot);
    const ownerUserId = 'usr_00000000-0000-7011-88df-c2b1e8466b6f';
    const workspaceId = 'ws_00000000-0000-7c1f-9bfb-ef82611610b6';

    try {
      applyMigrations(coreDb);
      const now = Date.now();
      coreDb.sqlite
        .prepare(
          `INSERT INTO users (
            id, display_name, email, email_verified, created_at, updated_at, kind
          ) VALUES (?, 'Owner', 'owner@example.com', false, ?, ?, 'human')`
        )
        .run(ownerUserId, now, now);
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
      // P04: member facts live in the selected Workspace generation; Core keeps no member table.
      expect(
        coreDb.sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_members'"
          )
          .get()
      ).toBeUndefined();
      const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
      try {
        expect(
          workspaceDb.sqlite.prepare('PRAGMA foreign_key_list(workspace_members)').all()
        ).toEqual([
          expect.objectContaining({ from: 'invitation_id', table: 'workspace_invitations' }),
        ]);
        const insertMember = workspaceDb.sqlite.prepare(
          `INSERT INTO workspace_members (
            workspace_id, user_id, status, invitation_id, joined_at, removed_at,
            revision, created_at, updated_at
          ) VALUES (?, 'usr_00000000-0000-7a9e-8345-2bce44a3dce0', ?, NULL, ?, ?, ?, ?, ?)`
        );
        const at = '2026-07-19T00:00:00.000Z';
        expect(() => insertMember.run(workspaceId, 'left', at, at, 1, at, at)).toThrow();
        expect(() => insertMember.run(workspaceId, 'active', at, at, 1, at, at)).toThrow();
        expect(() => insertMember.run(workspaceId, 'removed', at, null, 1, at, at)).toThrow();
        expect(() => insertMember.run(workspaceId, 'active', at, null, 0, at, at)).toThrow();
      } finally {
        workspaceDb.sqlite.close();
      }
      // Identity validates the current Core user on every relation read.
      expect(resolveWorkspaceMembershipRelation(coreDb, workspaceId, ownerUserId)).toBe('owner');
      coreDb.sqlite.transaction(() => disableCanonicalUser(coreDb, ownerUserId))();
      expect(resolveWorkspaceMembershipRelation(coreDb, workspaceId, ownerUserId)).toBeNull();
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('enforces invitation lifecycle, invitee retention, and lookup indexes', () => {
    const dataRoot = createDataRoot();
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const now = Date.now();
      const createdAt = '2026-07-19T00:00:00.000Z';
      coreDb.sqlite
        .prepare(
          `INSERT INTO users (
            id, display_name, email, email_verified, created_at, updated_at, kind
          ) VALUES
            ('usr_00000000-0000-7011-88df-c2b1e8466b6f', 'Owner', 'owner@example.com', false, ?, ?, 'human'),
            ('usr_00000000-0000-7a9e-8345-2bce44a3dce0', 'Invitee', 'invitee@example.com', false, ?, ?, 'human')`
        )
        .run(now, now, now, now);
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        workspaceId: 'ws_00000000-0000-7c1f-9bfb-ef82611610b6',
      });
      const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7c1f-9bfb-ef82611610b6');
      const insertInvitation = workspaceDb.sqlite.prepare(
        `INSERT INTO workspace_invitations (
          invitation_id, workspace_id, invitee_user_id,
          inviter_user_id, status, expires_at, accepted_at, declined_at, revoked_at,
          revision, created_at, updated_at
        ) VALUES (
          ?, 'ws_00000000-0000-7c1f-9bfb-ef82611610b6', 'usr_00000000-0000-7a9e-8345-2bce44a3dce0', 'usr_00000000-0000-7011-88df-c2b1e8466b6f', ?,
          '2026-07-26T00:00:00.000Z', ?, NULL, NULL, 1, ?, ?
        )`
      );

      expect(() =>
        insertInvitation.run(
          'inv_00000000-0000-73d7-b2e3-893276fb5645',
          'accepted',
          null,
          createdAt,
          createdAt
        )
      ).toThrow();

      insertInvitation.run(
        'inv_00000000-0000-7193-8d2d-2af4371e1697',
        'pending',
        null,
        createdAt,
        createdAt
      );

      expect(() =>
        insertInvitation.run(
          'inv_00000000-0000-7ee2-bd01-709c0aef6e0e',
          'pending',
          null,
          createdAt,
          createdAt
        )
      ).toThrow();
      // Identity exposes deactivation only (docs/core/identity.md:95): the invitee and the
      // invitation history stay, and the disabled invitee can no longer accept.
      coreDb.sqlite.transaction(() =>
        disableCanonicalUser(coreDb, 'usr_00000000-0000-7a9e-8345-2bce44a3dce0')
      )();
      expect(
        coreDb.sqlite.transaction(() =>
          acceptWorkspaceInvitation({
            coreDb,
            workspaceId: 'ws_00000000-0000-7c1f-9bfb-ef82611610b6',
            invitationId: 'inv_00000000-0000-7193-8d2d-2af4371e1697',
            inviteeUserId: 'usr_00000000-0000-7a9e-8345-2bce44a3dce0',
            expectedRevision: 1,
          })
        )()
      ).toEqual({ kind: 'workspace_access_denied' });
      expect(
        coreDb.sqlite
          .prepare('SELECT status FROM users WHERE id = ?')
          .pluck()
          .get('usr_00000000-0000-7a9e-8345-2bce44a3dce0')
      ).toBe('disabled');
      expect(
        workspaceDb.sqlite
          .prepare('SELECT status FROM workspace_invitations WHERE invitation_id = ?')
          .pluck()
          .get('inv_00000000-0000-7193-8d2d-2af4371e1697')
      ).toBe('pending');
      expect(
        workspaceDb.sqlite
          .prepare(
            `SELECT name
             FROM sqlite_master
             WHERE type = 'index'
               AND tbl_name = 'workspace_invitations'
               AND sql IS NOT NULL
             ORDER BY name`
          )
          .all()
          .map((row) => (row as { name: string }).name)
      ).toEqual([
        'workspace_invitations_code_digest_idx',
        'workspace_invitations_invitee_idx',
        'workspace_invitations_pending_idx',
        'workspace_invitations_workspace_idx',
      ]);
      workspaceDb.sqlite.close();
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('does not upgrade a predecessor migration ledger', () => {
    const dataRoot = createDataRoot();
    const coreDb = openCoreDb(dataRoot);

    try {
      coreDb.sqlite.exec(
        'CREATE TABLE schema_migrations (id text PRIMARY KEY NOT NULL, applied_at text NOT NULL)'
      );
      coreDb.sqlite
        .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
        .run('core_predecessor_setup', '2026-08-29T00:00:00.000Z');

      expect(() => applyMigrations(coreDb)).toThrow(/schema_migrations.*already exists/);
      expect(listTableNames(coreDb)).toEqual(['schema_migrations']);
      expect(
        coreDb.sqlite.prepare('SELECT id FROM schema_migrations ORDER BY id').pluck().all()
      ).toEqual(['core_predecessor_setup']);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('keeps schema mutation SQL inside the committed setup or exact cold cutover', () => {
    const sourceRoot = join(process.cwd(), 'src');
    const schemaMutationPattern = new RegExp(
      `\\b(?:${['CREATE', 'ALTER', 'DROP'].join('|')})\\s+TABLE\\b`,
      'i'
    );
    const offenders = listSourceFiles(sourceRoot)
      .filter((path) => !path.endsWith('migrate.test.ts'))
      .filter((path) => !path.endsWith(`generative-kernel${sep}native.ts`))
      // The populated Light App fixture verifies real native format migration and snapshot restore.
      .filter((path) => !path.endsWith(`generative-kernel${sep}snapshots.test.ts`))
      // The canonical User reader fixture uses a private physical-database marker.
      .filter((path) => path !== join(sourceRoot, 'storage', 'db.test.ts'))
      // These exact tests inject SQL faults into private databases; they own no production schema.
      .filter((path) => path !== join(sourceRoot, 'storage', 'security-trigger-disabled.test.ts'))
      // Pressure telemetry creates only a witness table in disposable SQLite databases.
      .filter(
        (path) => path !== join(sourceRoot, 'storage', 'control-store-pressure-telemetry.test.ts')
      )
      // The cold User reader fixture injects only an unsupported predecessor ledger after private setup.
      .filter((path) => path !== join(sourceRoot, 'storage', 'cold-user-opening-native.test.ts'))
      // Layout-report fixture faults remove only a closed test User ledger; the public diagnostic must not repair it.
      .filter(
        (path) => path !== join(sourceRoot, 'storage', 'storage-layout-private-readers.test.ts')
      )
      .filter((path) => path !== join(sourceRoot, 'workspace-retirement.test.ts'))
      .filter((path) => path !== join(sourceRoot, 'operation-error.test.ts'))
      .filter((path) => path !== join(sourceRoot, 'server-thread-operation-projections.test.ts'))
      .filter((path) => path !== join(sourceRoot, 'worker-mcp-routes.test.ts'))
      // The Factory retirement observer must share the native writer's private fixture database.
      .filter((path) => path !== join(sourceRoot, 'runtime', 'turn-executor-factory.test.ts'))
      .filter((path) => !path.endsWith(`bootstrap${sep}scope-admission.test.ts`))
      .filter((path) => !path.endsWith(`runtime${sep}pending-requests.scope-admission.test.ts`))
      .filter((path) => !path.endsWith(`storage${sep}workspace-file-admission.test.ts`))
      .filter((path) => {
        let source = readFileSync(path, 'utf8');
        // These fault instruments use only exact disposable statements in test databases.
        // Any other schema mutation in any of these files still fails this check.
        const exactDisposableStatements = new Map<string, readonly string[]>([
          [
            join(sourceRoot, 'runtime', 'worker-first-release-faults.test.ts'),
            ['CREATE TABLE test_successor_drains (binding TEXT);'],
          ],
          [
            join(sourceRoot, 'test-support', 'boot-walk-evidence.ts'),
            [`ALTER TABLE \${from} RENAME TO \${to}`],
          ],
          [
            join(sourceRoot, 'runtime', 'administrator-cleanup-view.test.ts'),
            [`ALTER TABLE \${table} RENAME TO \${table}_held`],
          ],
          [
            join(sourceRoot, 'storage', 'core-write-c1-client.test.ts'),
            ['CREATE TABLE t (id INTEGER PRIMARY KEY)'],
          ],
          [
            join(sourceRoot, 'storage', 'core-write-c2a.test.ts'),
            [
              'CREATE TABLE items (id TEXT PRIMARY KEY)',
              'CREATE TABLE rows (id TEXT PRIMARY KEY)',
              'CREATE TABLE t (id TEXT PRIMARY KEY)',
              'CREATE TABLE IF NOT EXISTS p (id TEXT)',
              'CREATE TABLE IF NOT EXISTS peer (id TEXT)',
            ],
          ],
          [
            join(sourceRoot, 'storage', 'core-write-c2b.test.ts'),
            ['CREATE TABLE items (id TEXT PRIMARY KEY)'],
          ],
          [
            join(sourceRoot, 'storage', 'u4-acceptance-a.test.ts'),
            [
              'CREATE TABLE missing_reply (id TEXT PRIMARY KEY)',
              'CREATE TABLE accessor_check (id INTEGER)',
            ],
          ],
          [
            join(sourceRoot, 'storage', 'w1-a-rules.test.ts'),
            ['CREATE TABLE receipt_effect(n INTEGER)', 'CREATE TABLE ack_effect(n INTEGER)'],
          ],
          [
            join(sourceRoot, 'storage', 'w1-b-verify2-repro.test.ts'),
            [
              `    CREATE TABLE host_native_handoff_outbox_bogus (
      handoff_id text PRIMARY KEY NOT NULL,
      target_id text NOT NULL,
      object_id text NOT NULL,
      handoff_kind text NOT NULL,
      original_key text NOT NULL,
      result_digest text NOT NULL,
      projection_json text NOT NULL,
      state text NOT NULL,
      created_at text NOT NULL,
      completed_at text,
      schema_version integer NOT NULL
    );`,
              'DROP TABLE host_native_handoff_outbox;',
              'ALTER TABLE host_native_handoff_outbox_bogus RENAME TO host_native_handoff_outbox;',
            ],
          ],
          [
            join(sourceRoot, 'storage', 'w1-fix2-delta-a-acceptance.test.ts'),
            [
              'CREATE TABLE replay_check (n INTEGER)',
              'CREATE TABLE first_table (n INTEGER)',
              'CREATE TABLE second_table (n INTEGER)',
              'CREATE TABLE draining (n INTEGER)',
              'CREATE TABLE one_scope (n INTEGER)',
              'CREATE TABLE prune_probe (n INTEGER)',
            ],
          ],
          [
            join(sourceRoot, 'storage', 'w1-u3-acceptance-a.test.ts'),
            [
              'CREATE TABLE replay_probe (n INTEGER)',
              'CREATE TABLE race_probe(ready INTEGER);',
              'CREATE TABLE IF NOT EXISTS cross_entry (n INTEGER)',
              'CREATE TABLE stale_owner(n INTEGER)',
              'CREATE TABLE model_abort (n INTEGER)',
              'CREATE TABLE model_exit (n INTEGER)',
            ],
          ],
          [
            join(sourceRoot, 'storage', 'w1-u3-delta-b-acceptance.test.ts'),
            ['CREATE TABLE u3_probe(n INTEGER)', 'CREATE TABLE retry_probe(n INTEGER UNIQUE)'],
          ],
          [
            join(sourceRoot, 'storage', 'w1-u3-delta-b-r2-acceptance.test.ts'),
            [
              'CREATE TABLE retry_probe(n INTEGER UNIQUE)',
              'CREATE TABLE drain_probe(n INTEGER)',
              'CREATE TABLE ack_probe(v TEXT)',
            ],
          ],
        ]);
        for (const allowed of exactDisposableStatements.get(path) ?? []) {
          source = source.replaceAll(allowed, '');
        }
        // Match one complete literal at its disposable fixture, so a duplicate or a renamed table still fails.
        if (path === join(sourceRoot, 'storage', 'w1-u3-delta-b-r2-acceptance.test.ts'))
          source = source.replace("'CREATE TABLE ack_carrier(n INTEGER)'", '');
        if (path === join(sourceRoot, 'worker-control-routes.test.ts'))
          source = source.replace("'DROP TABLE worker_control_sequence_fingerprints'", '');
        return schemaMutationPattern.test(source);
      })
      .map((path) => relative(process.cwd(), path));

    expect(offenders).toEqual([]);
  });
});

describe('native Drizzle migrate', () => {
  it('reapplies a fully migrated Workspace journal through the 5 ms Main handle while a writer holds its lock', async () => {
    const root = createDataRoot();
    const store = createTestStore({ dataRoot: root });
    const workspace = await store.createWorkspace('Complete native journal lock fixture');
    await shutdownControlStoreWorkerClient();
    const db = openWorkspaceDb(root, workspace.id);
    let blocker: Worker | undefined;
    try {
      applyScopedMigrations(db);
      const journal = JSON.parse(
        readFileSync(new URL('../../drizzle/workspace/meta/_journal.json', import.meta.url), 'utf8')
      ) as { entries: Array<{ tag: string }> };
      expect(listMigrationIds(db, 'workspace')).toEqual(
        journal.entries.map((entry) => `workspace_${entry.tag}`)
      );
      // DX bounds this real Main handle at 5 ms; the native default would hide contention.
      expect(db.sqlite.pragma('busy_timeout', { simple: true })).toBe(5);
      const ledger = db.sqlite.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all();
      const before = db.sqlite.serialize();
      const state = new Int32Array(new SharedArrayBuffer(8));
      // Reuse the native lock-fixture pattern: a second real connection owns and releases the lock.
      blocker = new Worker(
        `const { parentPort, workerData } = require('node:worker_threads');
         const Database = require(workerData.databaseModule);
         const state = new Int32Array(workerData.state);
         const sqlite = new Database(workerData.path, { fileMustExist: true, timeout: 5 });
         try {
           sqlite.exec('BEGIN IMMEDIATE');
           Atomics.store(state, 1, 1);
           parentPort.postMessage('locked');
           Atomics.wait(state, 0, 0);
           Atomics.wait(state, 1, 1, 50);
         } finally {
           Atomics.store(state, 1, 0);
           if (sqlite.inTransaction) sqlite.exec('ROLLBACK');
           sqlite.close();
         }`,
        {
          eval: true,
          workerData: {
            databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
            path: db.sqlite.name,
            state: state.buffer,
          },
        }
      );
      const exited = once(blocker, 'exit');
      void exited.catch(() => undefined);
      try {
        expect((await once(blocker, 'message'))[0]).toBe('locked');
        expect(Atomics.load(state, 1)).toBe(1);
        // Start the 50 ms interval only after Main observes the lock; release needs no Main callback.
        Atomics.store(state, 0, 1);
        Atomics.notify(state, 0);
        expect(() => applyNativeScopeMigrations(db.sqlite, 'workspace')).not.toThrow();
        // A return after lock release cannot prove the coordinator's no-write-lock assumption.
        expect(Atomics.load(state, 1)).toBe(1);
        expect(db.sqlite.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all()).toEqual(
          ledger
        );
        expect(db.sqlite.serialize().equals(before)).toBe(true);
      } finally {
        Atomics.store(state, 0, 1);
        Atomics.notify(state, 0);
        expect((await exited)[0]).toBe(0);
      }
    } finally {
      await blocker?.terminate();
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('applies a second pending SQL file exactly once', () => {
    const folder = createNativeJournalFolder([
      {
        tag: '0000_setup',
        when: 1000,
        sql: 'CREATE TABLE t0 (id text PRIMARY KEY NOT NULL);',
      },
    ]);
    const dbPath = join(folder, 'db.sqlite');
    const first = new Database(dbPath);
    applyNativeScopeMigrations(first, 'core', folder);
    first.prepare('INSERT INTO t0 (id) VALUES (?)').run('retained');
    first.close();

    appendNativeJournalEntry(folder, {
      tag: '0001_pending',
      when: 2000,
      sql: 'CREATE TABLE t1 (id text PRIMARY KEY NOT NULL);',
    });
    const sqlite = new Database(dbPath);

    try {
      applyNativeScopeMigrations(sqlite, 'core', folder);
      applyNativeScopeMigrations(sqlite, 'core', folder);

      expect(listAppliedNativeMigrationIds(sqlite, 'core', folder)).toEqual([
        'core_0000_setup',
        'core_0001_pending',
      ]);
      expect(countNativeLedgerRows(sqlite)).toBe(2);
      expect(listTableNames({ sqlite })).toEqual(['__drizzle_migrations', 't0', 't1']);
      expect(sqlite.prepare('SELECT id FROM t0 ORDER BY id').pluck().all()).toEqual(['retained']);
    } finally {
      sqlite.close();
    }
  });

  it('rolls back an atomic pending batch when a later SQL file fails', () => {
    const folder = createNativeJournalFolder([
      {
        tag: '0000_setup',
        when: 1000,
        sql: 'CREATE TABLE t0 (id text PRIMARY KEY NOT NULL);',
      },
      {
        tag: '0001_pending',
        when: 2000,
        sql: 'CREATE TABLE t1 (id text PRIMARY KEY NOT NULL);\n--> statement-breakpoint\nCREATE TABLE t1 (id text PRIMARY KEY NOT NULL);',
      },
    ]);
    const sqlite = new Database(join(folder, 'db.sqlite'));

    try {
      expect(() => applyNativeScopeMigrations(sqlite, 'core', folder)).toThrow(BootConfigError);
      expect(listAppliedNativeMigrationIds(sqlite, 'core', folder)).toEqual([]);
      expect(countNativeLedgerRows(sqlite)).toBe(0);
      expect(listTableNames({ sqlite })).toEqual(['__drizzle_migrations']);
    } finally {
      sqlite.close();
    }
  });

  it('keeps the initiating native migration diagnostic when rollback also fails', async () => {
    const folder = createNativeJournalFolder([
      { tag: '0000_setup', when: 1000, sql: 'CREATE TABLE retained (id text PRIMARY KEY);' },
    ]);
    const sqlite = new Database(join(folder, 'db.sqlite'));
    const privateValue = 'private-migration-payload';
    const failingSql = `INSERT INTO pending_rows (id) VALUES ('${privateValue}');`;
    const initiatingFailure = new Database.SqliteError(
      `Cannot open ${join(folder, 'private-temp')} while executing ${failingSql}`,
      'SQLITE_IOERR_GETTEMPPATH'
    );
    let restorePrepare: (() => void) | undefined;
    let injected = false;
    let rollbackFailure: unknown;
    const laterPhase = vi.fn(() => ({ status: 'ok' as const }));

    try {
      applyNativeScopeMigrations(sqlite, 'core', folder);
      sqlite.prepare('INSERT INTO retained (id) VALUES (?)').run('keep');
      const ledger = sqlite.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all();
      appendNativeJournalEntry(folder, {
        tag: '0001_pending',
        when: 2000,
        sql: `CREATE TABLE pending_rows (id text PRIMARY KEY);\n--> statement-breakpoint\n${failingSql}`,
      });
      const prepare = sqlite.prepare.bind(sqlite);
      const prepareFault = vi.spyOn(sqlite, 'prepare').mockImplementation((sql) => {
        const statement = prepare(sql);
        if (sql.trim() === failingSql) {
          vi.spyOn(statement, 'run').mockImplementation(() => {
            injected = true;
            // Model SQLite's automatic transaction rollback after an initiating I/O fault.
            sqlite.exec('ROLLBACK');
            throw initiatingFailure;
          });
        } else if (sql.trim().toUpperCase() === 'ROLLBACK') {
          const run = statement.run.bind(statement);
          vi.spyOn(statement, 'run').mockImplementation((...parameters) => {
            try {
              return run(...parameters);
            } catch (error) {
              rollbackFailure = error;
              throw error;
            }
          });
        }
        return statement;
      });
      restorePrepare = () => prepareFault.mockRestore();

      const result = await runBootPhases({
        bootId: 'boot_migration_io_fault',
        phases: [
          {
            name: 'migrations',
            subsystem: 'storage',
            critical: true,
            run: () => {
              applyNativeScopeMigrations(sqlite, 'core', folder);
              return { status: 'ok' };
            },
          },
          { name: 'policy', subsystem: 'policy', critical: true, run: laterPhase },
        ],
      });

      expect(injected).toBe(true);
      expect(rollbackFailure).toBeInstanceOf(Database.SqliteError);
      expect(rollbackFailure).toMatchObject({ code: 'SQLITE_ERROR' });
      expect(result.outcomes).toHaveLength(1);
      expect(result.outcomes[0]).toMatchObject({
        outcome: { status: 'failed', reason: { code: 'migrations.failed' } },
      });
      expect(result.readiness).toMatchObject({
        acceptingProductWork: false,
        overall: 'failed',
        subsystems: { storage: { state: 'failed' } },
      });
      expect(laterPhase).not.toHaveBeenCalled();
      const message = formatBootFailureMessage(result);
      // Bootstrap phase 4 and #501 require the exact migration tag and initiating SQLite code.
      expect(message).toContain('0001_pending');
      expect(message).toContain('SQLITE_IOERR_GETTEMPPATH');
      // Statement numbers are one-based: the failed INSERT is statement 2 in this migration.
      expect(message).toMatch(/statement(?:[\s_]+index)?\s*[:=#]?\s*2\b/i);
      expect(message).toMatch(/SQLITE_IOERR_GETTEMPPATH[\s\S]*rollback[\s\S]*SQLITE_ERROR/i);
      for (const sensitive of [folder, failingSql, privateValue, initiatingFailure.message]) {
        expect(message).not.toContain(sensitive);
        expect(JSON.stringify(result)).not.toContain(sensitive);
      }
      expect(sqlite.inTransaction).toBe(false);
      expect(sqlite.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all()).toEqual(
        ledger
      );
      expect(listAppliedNativeMigrationIds(sqlite, 'core', folder)).toEqual(['core_0000_setup']);
      expect(sqlite.prepare('SELECT id FROM retained').pluck().all()).toEqual(['keep']);
      expect(listTableNames({ sqlite })).toEqual(['__drizzle_migrations', 'retained']);
    } finally {
      restorePrepare?.();
      sqlite.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('keeps earlier exact native rows when a later pending SQL file fails', () => {
    const folder = createNativeJournalFolder([
      {
        tag: '0000_setup',
        when: 1000,
        sql: 'CREATE TABLE t0 (id text PRIMARY KEY NOT NULL);',
      },
    ]);
    const sqlite = new Database(join(folder, 'db.sqlite'));

    try {
      applyNativeScopeMigrations(sqlite, 'core', folder);
      appendNativeJournalEntry(folder, {
        tag: '0001_pending',
        when: 2000,
        sql: 'CREATE TABLE t1 (id text PRIMARY KEY NOT NULL);\n--> statement-breakpoint\nCREATE TABLE t1 (id text PRIMARY KEY NOT NULL);',
      });

      expect(() => applyNativeScopeMigrations(sqlite, 'core', folder)).toThrow(BootConfigError);
      expect(listAppliedNativeMigrationIds(sqlite, 'core', folder)).toEqual(['core_0000_setup']);
      expect(countNativeLedgerRows(sqlite)).toBe(1);
      expect(listTableNames({ sqlite })).toEqual(['__drizzle_migrations', 't0']);
    } finally {
      sqlite.close();
    }
  });

  it('applies each scope journal only to that scope database', () => {
    const coreFolder = createNativeJournalFolder([
      {
        tag: '0000_setup',
        when: 1000,
        sql: 'CREATE TABLE core_only (id text PRIMARY KEY NOT NULL);',
      },
    ]);
    const userFolder = createNativeJournalFolder([
      {
        tag: '0000_setup',
        when: 1000,
        sql: 'CREATE TABLE user_only (id text PRIMARY KEY NOT NULL);',
      },
    ]);
    const coreSqlite = new Database(join(coreFolder, 'db.sqlite'));
    const userSqlite = new Database(join(userFolder, 'db.sqlite'));

    try {
      applyNativeScopeMigrations(coreSqlite, 'core', coreFolder);
      applyNativeScopeMigrations(userSqlite, 'user', userFolder);

      expect(listTableNames({ sqlite: coreSqlite })).toEqual(['__drizzle_migrations', 'core_only']);
      expect(listTableNames({ sqlite: userSqlite })).toEqual(['__drizzle_migrations', 'user_only']);
      expect(listAppliedNativeMigrationIds(coreSqlite, 'core', coreFolder)).toEqual([
        'core_0000_setup',
      ]);
      expect(listAppliedNativeMigrationIds(userSqlite, 'user', userFolder)).toEqual([
        'user_0000_setup',
      ]);
    } finally {
      userSqlite.close();
      coreSqlite.close();
    }
  });

  it('fails closed when a journal entry has no SQL file', () => {
    const folder = createNativeJournalFolder([
      {
        tag: '0000_setup',
        when: 1000,
      },
    ]);
    const sqlite = new Database(join(folder, 'db.sqlite'));

    try {
      expect(() => applyNativeScopeMigrations(sqlite, 'core', folder)).toThrow(
        /Missing core native Drizzle SQL/
      );
      expect(listAppliedNativeMigrationIds(sqlite, 'core', folder)).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it('fails closed when native journal metadata is corrupt', () => {
    const folder = createNativeJournalFolder([
      {
        tag: '0000_setup',
        when: 1000,
        sql: 'CREATE TABLE t0 (id text PRIMARY KEY NOT NULL);',
      },
    ]);
    writeFileSync(join(folder, 'meta', '_journal.json'), '{"version":"7","dialect":"sqlite"}\n');
    const sqlite = new Database(join(folder, 'db.sqlite'));

    try {
      expect(() => listAppliedNativeMigrationIds(sqlite, 'core', folder)).toThrow(
        /Corrupt native Drizzle journal/
      );
    } finally {
      sqlite.close();
    }
  });

  it('does not infer applied native ids from the maximum ledger timestamp', () => {
    const folder = createNativeJournalFolder([
      {
        tag: '0000_setup',
        when: 1000,
        sql: 'CREATE TABLE t0 (id text PRIMARY KEY NOT NULL);',
      },
    ]);
    const sqlite = new Database(join(folder, 'db.sqlite'));

    try {
      applyNativeScopeMigrations(sqlite, 'core', folder);
      appendNativeJournalEntry(folder, {
        tag: '0001_pending',
        when: 2000,
        sql: 'CREATE TABLE t1 (id text PRIMARY KEY NOT NULL);',
      });
      sqlite
        .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
        .run('unmatched-native-row', 999999);

      expect(listAppliedNativeMigrationIds(sqlite, 'core', folder)).toEqual(['core_0000_setup']);
    } finally {
      sqlite.close();
    }
  });
});

/**
 * Creates one native Drizzle journal folder for migrate tests.
 *
 * @param entries Journal entries. Omit `sql` to leave the referenced file missing.
 * @returns Absolute journal folder path.
 */
function createNativeJournalFolder(
  entries: ReadonlyArray<{ readonly tag: string; readonly when: number; readonly sql?: string }>
): string {
  const dir = mkdtempSync(join(tmpdir(), 'openkit-native-migrate-'));
  mkdirSync(join(dir, 'meta'));
  writeNativeJournal(dir, entries);
  for (const entry of entries) {
    if (entry.sql !== undefined) {
      writeFileSync(join(dir, `${entry.tag}.sql`), entry.sql);
    }
  }
  return dir;
}

/**
 * Appends one journal entry and optional SQL file to an existing native folder.
 *
 * @param folder Native journal folder.
 * @param entry Journal entry to append.
 */
function appendNativeJournalEntry(
  folder: string,
  entry: { readonly tag: string; readonly when: number; readonly sql?: string }
): void {
  const journalPath = join(folder, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
    entries: Array<{ idx: number; tag: string; when: number }>;
  };
  writeNativeJournal(folder, [
    ...journal.entries.map((existing) => ({ tag: existing.tag, when: existing.when })),
    entry,
  ]);
  if (entry.sql !== undefined) {
    writeFileSync(join(folder, `${entry.tag}.sql`), entry.sql);
  }
}

/**
 * Writes `_journal.json` for the supplied entries.
 *
 * @param folder Native journal folder.
 * @param entries Journal entries.
 */
function writeNativeJournal(
  folder: string,
  entries: ReadonlyArray<{ readonly tag: string; readonly when: number }>
): void {
  writeFileSync(
    join(folder, 'meta', '_journal.json'),
    `${JSON.stringify({
      dialect: 'sqlite',
      entries: entries.map((entry, idx) => ({
        breakpoints: true,
        idx,
        tag: entry.tag,
        version: '6',
        when: entry.when,
      })),
      version: '7',
    })}\n`
  );
}

/**
 * Counts native Drizzle ledger rows.
 *
 * @param sqlite Open SQLite connection.
 * @returns Ledger row count, or 0 when the table is absent.
 */
function countNativeLedgerRows(sqlite: Database.Database): number {
  const table = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get('__drizzle_migrations');
  if (!table) {
    return 0;
  }
  return Number(sqlite.prepare('SELECT COUNT(*) FROM __drizzle_migrations').pluck().get());
}

describe('portable native ledger validation', () => {
  function migratedWorkspace() {
    const root = createDataRoot();
    const db = openWorkspaceDb(root, testEntityId('ws', 'portable-ledger-workspace'));
    applyScopedMigrations(db);
    return { root, db };
  }

  function ledgerWhens(db: { sqlite: Database.Database }): number[] {
    return (
      db.sqlite.prepare('SELECT created_at FROM __drizzle_migrations').all() as {
        created_at: number;
      }[]
    ).map((row) => Number(row.created_at));
  }

  it('accepts the full current Workspace migration sequence', () => {
    const { root, db } = migratedWorkspace();
    try {
      expect(ledgerWhens(db).length).toBe(2);
      expect(() => assertPortableNativeLedger(db.sqlite, 'workspace')).not.toThrow();
    } finally {
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses an incomplete sequence missing the newest migration', () => {
    const { root, db } = migratedWorkspace();
    try {
      const whens = ledgerWhens(db).sort((left, right) => left - right);
      db.sqlite.prepare('DELETE FROM __drizzle_migrations WHERE created_at = ?').run(whens[1]);
      expect(ledgerWhens(db).length).toBe(1);
      expect(() => assertPortableNativeLedger(db.sqlite, 'workspace')).toThrow(
        /migration_unsupported_workspace|Unsupported workspace/
      );
    } finally {
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses an unknown ledger row', () => {
    const { root, db } = migratedWorkspace();
    try {
      db.sqlite
        .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
        .run('0'.repeat(64), Date.now() + 86_400_000);
      expect(() => assertPortableNativeLedger(db.sqlite, 'workspace')).toThrow(
        /migration_unsupported_workspace|Unsupported workspace/
      );
    } finally {
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a sequence missing the baseline row', () => {
    const { root, db } = migratedWorkspace();
    try {
      const whens = ledgerWhens(db).sort((left, right) => left - right);
      db.sqlite.prepare('DELETE FROM __drizzle_migrations WHERE created_at = ?').run(whens[0]);
      expect(() => assertPortableNativeLedger(db.sqlite, 'workspace')).toThrow(
        /migration_unsupported_workspace|Unsupported workspace/
      );
    } finally {
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['TEXT', (when: number) => `0x${when.toString(16)}`],
    ['BLOB', (when: number) => Buffer.from(String(when))],
  ])('refuses a coerced %s representation of the newest migration timestamp', (kind, malformed) => {
    const { root, db } = migratedWorkspace();
    try {
      const whens = ledgerWhens(db).sort((left, right) => left - right);
      const newest = whens[1]!;
      db.sqlite
        .prepare('UPDATE __drizzle_migrations SET created_at = ? WHERE created_at = ?')
        .run(malformed(newest), newest);
      expect(
        db.sqlite
          .prepare('SELECT count(*) FROM __drizzle_migrations WHERE created_at = ?')
          .pluck()
          .get(newest)
      ).toBe(0);
      expect(
        db.sqlite
          .prepare(
            'SELECT typeof(created_at) FROM __drizzle_migrations ORDER BY rowid DESC LIMIT 1'
          )
          .pluck()
          .get()
      ).toBe(kind.toLowerCase());
      expect(() => assertPortableNativeLedger(db.sqlite, 'workspace')).toThrow(
        /migration_unsupported_workspace|Unsupported workspace/
      );
    } finally {
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a ledger row whose hash does not match the shipped migration', () => {
    const { root, db } = migratedWorkspace();
    try {
      const whens = ledgerWhens(db).sort((left, right) => left - right);
      db.sqlite
        .prepare('UPDATE __drizzle_migrations SET hash = ? WHERE created_at = ?')
        .run('0'.repeat(64), whens[1]);
      expect(() => assertPortableNativeLedger(db.sqlite, 'workspace')).toThrow(
        /migration_unsupported_workspace|Unsupported workspace/
      );
    } finally {
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
