// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { WorkerOptions } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { ensureLocalUser } from '../test-support/local-user.js';
import { openTestServerWork } from '../test-support/server-work-store.js';
import { createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import type { ControlStoreProductReadHandle } from './control-store-product-records.js';
import {
  type CoreDb,
  openCoreReadDb,
  openWorkspaceReadDb,
  serverStoragePath,
  type WorkspaceDb,
} from './db.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { SECURITY_TRIGGER_OWNER } from './security-trigger-port.js';

const serverReadObservations = vi.hoisted(
  () => [] as Array<{ path: string; readonly: boolean; queryOnly: number }>
);

vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: WorkerOptions) {
        const name = String(filename);
        if (name.includes('core-write-c2a-read-worker')) {
          const require = createRequire(import.meta.url);
          const entry = name.startsWith('file:') ? name : pathToFileURL(name).href;
          const prelude = `
            const { parentPort, workerData } = require('node:worker_threads');
            const Database = require(workerData.databaseModule);
            const nativePrepare = Database.prototype.prepare;
            Database.prototype.prepare = function(...args) {
              if (this.name && this.name !== ':memory:') {
                let queryOnly = -1;
                try { queryOnly = Number(this.pragma('query_only', { simple: true })); } catch {}
                parentPort.postMessage({
                  __freshBaselineReadWorkerObserved: true,
                  path: this.name,
                  readonly: this.readonly === true,
                  queryOnly,
                });
              }
              return nativePrepare.apply(this, args);
            };
            import(workerData.entry);
          `;
          super(prelude, {
            ...options,
            eval: true,
            workerData: {
              databaseModule: require.resolve('better-sqlite3'),
              entry,
            },
          });
          return;
        }
        super(filename, options);
      }
      override emit(event: string | symbol, ...args: unknown[]): boolean {
        const raw = args[0] as Record<string, unknown> | undefined;
        if (event === 'message' && raw?.__freshBaselineReadWorkerObserved === true) {
          serverReadObservations.push({
            path: String(raw.path),
            readonly: raw.readonly === true,
            queryOnly: Number(raw.queryOnly),
          });
          return true;
        }
        return super.emit(event, ...args);
      }
    },
  };
});

const journalTags = {
  core: ['0000_baseline'],
  workspace: ['0000_baseline', '0001_external_agent_requester_kind'],
  user: ['0000_baseline'],
  app: ['0000_baseline'],
  'extensions/nanohost': ['0000_baseline'],
} as const;

// Signed owner partition from Appendix A. Keep this independent of the shipped DDL.
const k8Tables = {
  core: [
    'account',
    'audit_events',
    'control_execution_steps',
    'control_executions',
    'host_desired_objects', // FORMAT-02: backend-neutral desired-object rows (ENG-REFRAME-AS-RECOMMENDED-1213).
    'host_desired_revisions', // FORMAT-01: per-target desired-set revisions (ENG-REFRAME-AS-RECOMMENDED-1213).
    'host_native_handoff_outbox', // W1-U3 S4a: durable pending Native delivery.
    'host_object_blobs', // FORMAT-03: non-secret build-input bytes (ENG-REFRAME-AS-RECOMMENDED-1213).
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
  ],
  'extensions/nanohost': [
    'harness_handle_image_digests',
    'harness_handles',
    'harness_instance_records',
    'lifecycle_original_commits', // P03: original intent, committed state, and receipt readback.
    'nanohost_integration_identities',
    'nanohost_physical_epochs',
    'nanohost_runtime_targets',
    'nanohost_transport_tokens',
    'receipt_prune_horizon',
    'sandbox_participants', // U2 rc2 exact participant claim.
    'sandbox_runtime_records',
    'worker_backend_sessions',
    'worker_control_records',
    'worker_control_rejected_evidence',
    'worker_control_sequence_fingerprints',
    'worker_image_settlements',
    'worker_retirement_coverage', // S5-M6-REP retains original and member receipts.
    'worker_storage_bindings',
    'worker_storage_contributors',
  ],
} as const;

function compactSchemaSql(sql: string): string {
  return sql
    .replace(/[`"]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),])\s*/g, '$1')
    .trim();
}

function expectK8AttemptSchema(sqlite: Database.Database): void {
  const columns = [
    ['attempt_id', 'TEXT', 1, null, 1],
    ['queue_entry_id', 'TEXT', 1, null, 0],
    ['workspace_id', 'TEXT', 1, null, 0],
    ['thread_id', 'TEXT', 1, null, 0],
    ['turn_id', 'TEXT', 1, null, 0],
    ['launch_id', 'TEXT', 0, null, 0],
    ['input_ref', 'TEXT', 0, null, 0],
    ['binding_ref', 'TEXT', 0, null, 0],
    ['phase', 'TEXT', 1, null, 0],
    ['disposition', 'TEXT', 1, null, 0],
    ['operation_id', 'TEXT', 0, null, 0],
    ['deadline', 'TEXT', 0, null, 0],
    ['terminal_cause', 'TEXT', 0, null, 0],
    ['created_at', 'TEXT', 1, null, 0],
    ['schema_version', 'INTEGER', 1, '1', 0],
  ];
  expect(
    sqlite
      .prepare(`SELECT name,upper(type),"notnull",dflt_value,pk,hidden
      FROM pragma_table_xinfo('scheduler_execution_attempts') ORDER BY cid`)
      .raw()
      .all(),
    'K8 attempt columns'
  ).toEqual(columns.map((column) => [...column, 0]));

  const admissionScope = ['queue_entry_id', 'workspace_id', 'thread_id', 'turn_id'];
  expect(
    sqlite
      .prepare(`SELECT id,seq,"table","from","to",on_update,on_delete,match
      FROM pragma_foreign_key_list('scheduler_execution_attempts') ORDER BY id,seq`)
      .raw()
      .all()
  ).toEqual(
    admissionScope.map((name, seq) => [
      0,
      seq,
      'scheduler_admission_entries',
      name,
      name,
      'NO ACTION',
      'NO ACTION',
      'NONE',
    ])
  );
  const attemptSql = sqlite
    .prepare(`SELECT sql FROM sqlite_schema
    WHERE type='table' AND name='scheduler_execution_attempts'`)
    .pluck()
    .get() as string;
  const compactAttempt = compactSchemaSql(attemptSql);
  expect(compactAttempt.match(/CHECK\(/g)).toHaveLength(2);
  expect(compactAttempt.match(/CHECK\([^()]*\([^()]*\)\)/g)).toEqual([
    "CHECK(phase IN('open','closing','closed'))",
    "CHECK(disposition IN('not_accepted','accepted','unknown'))",
  ]);
  expect(
    sqlite
      .prepare(`SELECT origin,"unique",partial FROM pragma_index_list('scheduler_execution_attempts')
        WHERE origin <> 'c'`)
      .raw()
      .all()
  ).toEqual([['pk', 1, 0]]);
  const indexSql = sqlite
    .prepare(`SELECT sql FROM sqlite_schema
    WHERE type='index' AND tbl_name='scheduler_execution_attempts' AND sql IS NOT NULL
    ORDER BY name`)
    .pluck()
    .all() as string[];
  expect(indexSql.map(compactSchemaSql)).toEqual([
    'CREATE INDEX scheduler_execution_attempts_deadline_idx ON scheduler_execution_attempts(phase,deadline)',
    'CREATE INDEX scheduler_execution_attempts_lineage_idx ON scheduler_execution_attempts(workspace_id,thread_id,turn_id,launch_id,input_ref)',
    "CREATE UNIQUE INDEX scheduler_execution_attempts_live_launch_idx ON scheduler_execution_attempts(launch_id)WHERE phase <> 'closed' AND launch_id IS NOT NULL",
    "CREATE UNIQUE INDEX scheduler_execution_attempts_live_thread_idx ON scheduler_execution_attempts(workspace_id,thread_id)WHERE phase <> 'closed'",
    "CREATE UNIQUE INDEX scheduler_execution_attempts_live_turn_idx ON scheduler_execution_attempts(turn_id)WHERE phase <> 'closed'",
    'CREATE INDEX scheduler_execution_attempts_queue_idx ON scheduler_execution_attempts(queue_entry_id)',
  ]);
  const admissionIndexes = sqlite
    .prepare(`SELECT sql FROM sqlite_schema WHERE type='index'
    AND name IN ('scheduler_admission_entries_attempt_scope_idx', 'scheduler_admission_entries_non_terminal_turn_idx')
    ORDER BY name`)
    .pluck()
    .all() as string[];
  expect(admissionIndexes.map(compactSchemaSql)).toEqual([
    'CREATE UNIQUE INDEX scheduler_admission_entries_attempt_scope_idx ON scheduler_admission_entries(queue_entry_id,workspace_id,thread_id,turn_id)',
    "CREATE UNIQUE INDEX scheduler_admission_entries_non_terminal_turn_idx ON scheduler_admission_entries(turn_id)WHERE status IN('queued','admitted')",
  ]);
}

// NanoHost baseline reviewed against P03/P2/L0 and the frozen V7/V8 Host-store pin; harness_handles cut per SUP-AS-REVIEW-1212 F3. Re-signed after moving backend-neutral FORMAT-01/02/03 host_desired_* tables into core.sqlite per ENG-REFRAME-AS-RECOMMENDED-1213.
// W1-U3 S3a adds ACK, expiry, sequence and the one-row prune horizon (oracle ruling 4).
const signedNanoHostBaselineHash =
  'b9ea86aac631a237b9d5b1759d9d53972410ae73043f846d90b49a91d0a343b3';

describe('K8 exact Core and NanoHost schema', () => {
  it.each(['core', 'extensions/nanohost'] as const)('applies the signed %s journal', (scope) => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.pragma('foreign_keys = ON');
      applyNativeScopeMigrations(sqlite, scope);
      expect(
        sqlite
          .prepare(`SELECT name FROM sqlite_schema WHERE type='table'
        AND name NOT GLOB 'sqlite_*' AND name <> '__drizzle_migrations' ORDER BY name`)
          .pluck()
          .all()
      ).toEqual(k8Tables[scope]);
      const baseline = readFileSync(
        new URL(`../../drizzle/${scope}/0000_baseline.sql`, import.meta.url)
      );
      const shippedHash = createHash('sha256').update(baseline).digest('hex');
      if (scope === 'extensions/nanohost') expect(shippedHash).toBe(signedNanoHostBaselineHash);
      expect(sqlite.prepare('SELECT created_at,hash FROM __drizzle_migrations').all()).toEqual([
        { created_at: 1794664200000, hash: shippedHash },
      ]);
      expect(sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
      if (scope === 'core') expectK8AttemptSchema(sqlite);
    } finally {
      sqlite.close();
    }
  });
});

describe('fresh Core and Workspace setup', () => {
  it.each(['core', 'workspace', 'user', 'app', 'extensions/nanohost'] as const)(
    'packages the complete native journal and SQL for %s',
    (scope) => {
      const folder = new URL(`../../drizzle/${scope}/`, import.meta.url);
      const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', folder), 'utf8')) as {
        entries: Array<{ idx: number; tag: string }>;
      };
      const tags = journalTags[scope];
      expect(journal.entries.map(({ tag }) => tag)).toEqual(tags);
      expect(journal.entries.map(({ idx }) => idx)).toEqual(tags.map((_, index) => index));
      const sqlFiles = readdirSync(folder)
        .filter((name) => name.endsWith('.sql'))
        .sort();
      expect(sqlFiles).toEqual(tags.map((tag) => `${tag}.sql`));
      for (const file of sqlFiles)
        expect(readFileSync(new URL(file, folder), 'utf8')).toMatch(/\S/);
    }
  );

  it('initializes complete fresh scopes and publishes through the original native owners', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-fresh-baseline-'));
    const databases: Array<CoreDb | WorkspaceDb> = [];
    let serverReader: ControlStoreProductReadHandle | undefined;
    try {
      const setup = createTestCoreDb(dataRoot);
      databases.push(setup);
      const userId = ensureLocalUser(setup);
      const serverOwner = await openTestServerWork(setup);
      const { store } = serverOwner;
      const workspace = await store.createWorkspace('Fresh baseline Workspace');
      const serverThread = await store.createServerThread(
        'Fresh Server publication',
        undefined,
        undefined,
        {
          actor: { kind: 'user', id: userId },
          credentialRef: null,
        }
      );
      const workspaceThread = await store.createThread(workspace.id, 'Fresh Workspace publication');
      serverReadObservations.length = 0;
      expect(await store.getServerThread(serverThread.id)).toEqual(serverThread);
      const serverWorkPath = serverStoragePath(dataRoot, 'server-work');
      const serverWorkReads = serverReadObservations.filter((row) => row.path === serverWorkPath);
      expect(serverWorkReads.length).toBeGreaterThan(0);
      expect(serverWorkReads.every((row) => row.readonly && row.queryOnly === 1)).toBe(true);
      expect(store.getThread(workspace.id, workspaceThread.id)).toEqual(workspaceThread);
      expect(store.getWorkspace(workspace.id)).toMatchObject({
        id: workspace.id,
        name: workspace.name,
      });

      // Setup writers have closed. These are the existing read owners, not second serving writers.
      const core = openCoreReadDb(dataRoot);
      databases.push(core);
      const scoped = openWorkspaceReadDb(dataRoot, workspace.id);
      databases.push(scoped);
      for (const sqlite of [core.sqlite, scoped.sqlite]) {
        expect(sqlite.readonly).toBe(true);
        expect(sqlite.pragma('query_only', { simple: true })).toBe(1);
      }
      const serverReaderDb = new Database(serverWorkPath, {
        readonly: true,
        fileMustExist: true,
      });
      serverReader = { sqlite: serverReaderDb, close: () => serverReaderDb.close() };
      for (const sqlite of [core.sqlite, scoped.sqlite, serverReaderDb]) {
        expect(sqlite.pragma('foreign_key_check')).toEqual([]);
        expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
      }
      expect(
        core.sqlite.prepare("SELECT name FROM sqlite_schema WHERE name = 'control_threads'").get()
      ).toBeUndefined();
      expect(serverReaderDb.prepare('SELECT id FROM control_threads').all()).toEqual([
        { id: serverThread.id },
      ]);
      expect(
        serverReaderDb.prepare('SELECT COUNT(*) FROM __drizzle_migrations').pluck().get()
      ).toBe(1);

      const triggerTables = SECURITY_TRIGGER_OWNER.requiredTables;
      expect(
        core.sqlite
          .prepare(
            `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (${triggerTables.map(() => '?').join(',')})`
          )
          .all(...triggerTables)
      ).toEqual([]);

      // Full fresh Workspace publication includes its actual initial Knowledge authority.
      expect(
        scoped.sqlite.prepare('SELECT COUNT(*) FROM knowledge_notebook_heads').pluck().get()
      ).toBe(1);
      const snapshotColumns = scoped.sqlite.pragma(
        'table_info(mcp_tool_schema_snapshots)'
      ) as Array<{
        name: string;
        notnull: number;
        dflt_value: unknown;
      }>;
      expect(snapshotColumns.find(({ name }) => name === 'approved_schema_digest')).toMatchObject({
        notnull: 0,
        dflt_value: null,
      });

      // N3's Pending rebuild must retain its dashboard maintenance and lookup dependencies.
      // Actual automation admission/publication stays with security-alarm-publication.test.ts.
      const pendingDependencies = scoped.sqlite
        .prepare("SELECT name FROM sqlite_schema WHERE type IN ('index', 'trigger')")
        .pluck()
        .all();
      expect(pendingDependencies).toEqual(
        expect.arrayContaining([
          'pending_requests_thread_state_idx',
          'pending_requests_thread_active_idx',
          'pending_requests_goal_active_idx',
          'pending_requests_goal_scope_insert',
          'pending_requests_goal_scope_update',
          'goals_attention_scope_insert',
          'goals_attention_scope_delete',
          'goal_card_tasks_attention_scope_insert',
          'goal_card_tasks_attention_scope_delete',
        ])
      );

      // Fresh publication applies every migration in the owning scope.
      for (const db of databases) {
        expect
          .soft(
            db.sqlite.prepare('SELECT COUNT(*) FROM __drizzle_migrations').pluck().get(),
            db.scope
          )
          .toBe(journalTags[db.scope].length);
      }
    } finally {
      // The shared fixture owner closes readers, drains the actual native writer, then removes only this private root.
      serverReader?.close();
      await disposeTestStore(dataRoot, ...databases);
    }
  });
});
