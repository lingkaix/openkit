import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import ts from 'typescript6';
import { describe, expect, it } from 'vitest';
import { workerStorageProviderAddress } from '../runtime/worker-storage-binding-records.js';

const nanoCoreRoot = fileURLToPath(new URL('../../', import.meta.url));
const repositoryRoot = resolve(nanoCoreRoot, '../..');
const drizzleRoot = join(nanoCoreRoot, 'drizzle');

const scopeConfigs = import.meta.glob<{ out: string }>('../../drizzle.*.config.ts', {
  eager: true,
  import: 'default',
});
const ownerModules = import.meta.glob<Record<string, unknown>>(
  ['./*-owner.ts', './*-store-descriptor.ts', './*-schema.ts', './*-port.ts'],
  { eager: true }
);

type OwnerDescriptor = {
  readonly owner: string;
  readonly requiredTables: readonly string[];
  readonly journalFolder?: string;
};

function isOwnerDescriptor(value: unknown): value is OwnerDescriptor {
  return (
    typeof value === 'object' &&
    value !== null &&
    'owner' in value &&
    typeof value.owner === 'string' &&
    'requiredTables' in value &&
    Array.isArray(value.requiredTables)
  );
}

// StorageOwner is erased at runtime. Read its literal members from the owning declaration.
function registeredOwnerIds(): string[] {
  const path = fileURLToPath(new URL('./storage-owner.ts', import.meta.url));
  const registry = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
  const owners = registry.statements.find(
    (statement): statement is ts.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(statement) && statement.name.text === 'StorageOwner'
  );
  if (!owners || !ts.isUnionTypeNode(owners.type)) throw new Error('Missing StorageOwner registry');
  return owners.type.types.map((owner) => {
    if (!ts.isLiteralTypeNode(owner) || !ts.isStringLiteral(owner.literal)) {
      throw new Error('StorageOwner must name a storage owner');
    }
    return owner.literal.text;
  });
}

const owners = Object.values(ownerModules)
  .flatMap((module) => Object.values(module))
  .filter(isOwnerDescriptor);
const landedOwnerFolders = ['services', 'extensions'].flatMap((group) => {
  const container = join(drizzleRoot, group);
  return readdirSync(container, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(container, entry.name));
});
const registered = new Set(registeredOwnerIds());
const ownerJournals = landedOwnerFolders.filter((folder) => registered.has(basename(folder)));
const scopeJournals = Object.values(scopeConfigs).map((config) =>
  resolve(nanoCoreRoot, config.out)
);
const journals = [...new Set([...scopeJournals, ...ownerJournals])].sort();

// SCHEMA-CHECK-RELAX is limited to these existing constraints, not every retained family.
const sqlVersionFloorTables: Readonly<Record<string, readonly string[]>> = {
  core: ['control_execution_steps', 'control_executions'],
  workspace: [
    'control_agent_sessions',
    'control_execution_steps',
    'control_executions',
    'control_product_entries',
    'control_threads',
    'control_turns',
    'control_work_observations',
    'control_workspaces',
    'workspace_work_inputs',
  ],
  'services/server-work': [
    'control_product_entries',
    'control_threads',
    'control_turns',
    'control_work_observations',
    'server_work_intents',
  ],
};

function retainedTagChecks(definition: string): string[] {
  // Keep quoted SQL and comments whole so parentheses in them cannot change the CHECK boundary.
  const tokens = (
    definition.match(
      /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|\w+|>=|==|[^\s]/g
    ) ?? []
  ).filter((token) => !token.startsWith('--') && !token.startsWith('/*'));
  const checks: string[] = [];
  for (let start = 0; start < tokens.length - 1; start += 1) {
    if (tokens[start].toLowerCase() !== 'check' || tokens[start + 1] !== '(') continue;
    let depth = 1;
    let end = start + 2;
    for (; depth > 0 && end < tokens.length; end += 1) {
      if (tokens[end] === '(') depth += 1;
      if (tokens[end] === ')') depth -= 1;
    }
    const predicate = tokens
      .slice(start + 2, end - 1)
      .filter((token) => token !== '(' && token !== ')')
      .map((token) =>
        /^(?:schema_version|"schema_version"|`schema_version`|\[schema_version\])$/i.test(token)
          ? 'schema_version'
          : token
      );
    if (predicate.includes('schema_version')) checks.push(predicate.join(' '));
    start = end - 1;
  }
  return checks;
}

describe('storage cutover baseline', () => {
  it('covers the registered scope and owner journals', () => {
    expect(scopeJournals).not.toHaveLength(0);
    expect(owners).not.toHaveLength(0);
    expect(ownerJournals).toEqual(landedOwnerFolders);
    for (const { owner, journalFolder } of owners) {
      expect(registered).toContain(owner);
      const matches = ownerJournals.filter((path) =>
        journalFolder ? path === resolve(nanoCoreRoot, journalFolder) : basename(path) === owner
      );
      expect(matches, owner).toHaveLength(1);
    }
  });

  it('represents two disjoint held incarnations without the target-only unique index', () => {
    const sqlite = new DatabaseSync(':memory:');
    const singletonIndex = 'sandbox_runtime_records_held_target_idx';
    try {
      sqlite.exec('PRAGMA foreign_keys = ON');
      sqlite.exec(readFileSync(join(drizzleRoot, 'extensions/nanohost/0000_baseline.sql'), 'utf8'));
      expect(sqlite.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
      const indexes = sqlite.prepare('PRAGMA index_list(sandbox_runtime_records)').all() as {
        name: string;
        unique: number;
      }[];
      expect(
        indexes.map(({ name }) => name),
        singletonIndex
      ).not.toContain(singletonIndex);
      expect(
        indexes
          .filter((index) => index.unique === 1)
          .map(({ name }) => name)
          .sort()
      ).toEqual([
        'sandbox_runtime_records_attempt_idx',
        'sandbox_runtime_records_binding_idx',
        'sandbox_runtime_records_held_address_idx',
        'sandbox_runtime_records_held_volume_idx',
        'sandbox_runtime_records_integration_binding_idx',
        'sqlite_autoindex_sandbox_runtime_records_1',
      ]);
      for (const [name, columns] of [
        ['sandbox_runtime_records_attempt_idx', ['create_attempt_id']],
        ['sandbox_runtime_records_held_volume_idx', ['storage_ref']],
        [
          'sandbox_runtime_records_held_address_idx',
          ['provider_gateway_ref', 'provider_workspace', 'provider_address'],
        ],
      ] as const) {
        expect(
          sqlite
            .prepare(`PRAGMA index_info(${name})`)
            .all()
            .map((column) => column.name),
          name
        ).toEqual(columns);
      }
      expect(
        indexes.find(({ name }) => name === 'sandbox_runtime_records_target_idx')
      ).toMatchObject({
        unique: 0,
      });
      const target = allocateEntityId('host');
      const epoch = allocateEntityId('hepoch');
      const deployment = allocateEntityId('dep');
      sqlite
        .prepare(`INSERT INTO nanohost_runtime_targets
        (target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
         ready, fresh_empty, physical_epoch, observed_at, slot_count)
        VALUES (?, ?, ?, 1, 1, 1, 1, ?, '2026-11-30T00:00:00Z', 2)`)
        .run(target, target, deployment, epoch);
      const storage = sqlite.prepare(`INSERT INTO worker_storage_bindings
        (storage_ref, sandbox_id, runtime_target_id, deployment_id, workspace_id,
         scope_digest, layout_digest, platform_os, platform_architecture, owner_uid, owner_gid,
         working_directory, targets_json, revision, attachment_generation, state,
         current_agent_session_id, current_thread_id, current_work_slot_ref, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'linux', 'amd64', 1000, 1000, '/workspace', ?, 1, 1,
          'reserved', ?, ?, ?, '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z')`);
      const claim = sqlite.prepare(`INSERT INTO sandbox_runtime_records
        (sandbox_runtime_id, runtime_target_id, origin_host_epoch_id, storage_ref, writer_generation,
         schema_version, provider_gateway_ref, provider_workspace, provider_address,
         provider_mapping_version, create_attempt_id, create_operation_id, create_payload_digest,
         create_principal_ref, create_deadline, sandbox_binding_ref, sandbox_integration_binding_ref,
         sandbox_compatibility_key, image_digest, environment_class, max_open_sessions,
         max_harnesses, max_active_turns, lifecycle_state, health_state, drain_state, cleanup_state,
         created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, 1, 'format-gateway', 'format-workspace', ?, 1, ?, ?, ?, ?,
          '2026-12-01T00:00:00Z', ?, ?, ?, ?, 'static', 2, 2, 1, 'active', 'healthy',
          'accepting', 'none', '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z')`);
      const expected = [];
      // These are SQL format samples, not authorized Native placements or a two-slot service.
      for (const ordinal of [1, 2]) {
        const storageRef = allocateEntityId('wst');
        const incarnation = allocateEntityId('sbxi');
        const digest = String(ordinal).repeat(64);
        storage.run(
          storageRef,
          allocateEntityId('sbx'),
          target,
          deployment,
          allocateEntityId('ws'),
          `sha256:${digest}`,
          `sha256:${digest}`,
          JSON.stringify([{ target: '/workspace', volumeRef: `wsv_${digest.slice(0, 32)}` }]),
          allocateEntityId('as'),
          allocateEntityId('th'),
          `wsl_${digest.slice(0, 32)}`
        );
        claim.run(
          incarnation,
          target,
          epoch,
          storageRef,
          workerStorageProviderAddress(incarnation),
          allocateEntityId('attempt'),
          digest,
          digest,
          allocateEntityId('usr'),
          `binding-${ordinal}`,
          `carriage-${ordinal}`,
          digest,
          `sha256:${digest}`
        );
        expected.push({
          sandbox_runtime_id: incarnation,
          storage_ref: storageRef,
          runtime_target_id: target,
          writer_generation: 1,
          release_proof_ref: null,
        });
      }
      expect(sqlite.prepare('SELECT slot_count FROM nanohost_runtime_targets').get()).toEqual({
        slot_count: 2,
      });
      const held = sqlite
        .prepare(`SELECT sandbox_runtime_id, storage_ref, runtime_target_id,
        writer_generation, release_proof_ref FROM sandbox_runtime_records
        WHERE release_proof_ref IS NULL`)
        .all();
      expect(held).toHaveLength(2);
      expect(held).toEqual(expect.arrayContaining(expected));
      expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it.each(journals.map((folder) => [relative(drizzleRoot, folder), folder] as const))(
    '%s has one baseline at index zero and v1 retained SQL tags',
    (_journal, folder) => {
      const files = readdirSync(folder).filter((name) => name.endsWith('.sql'));
      expect(files).toEqual(['0000_baseline.sql']);
      const metadata = JSON.parse(readFileSync(join(folder, 'meta', '_journal.json'), 'utf8'));
      expect(metadata.entries).toEqual([expect.objectContaining({ idx: 0, tag: '0000_baseline' })]);

      const sqlite = new DatabaseSync(':memory:');
      try {
        sqlite.exec(readFileSync(join(folder, files[0]), 'utf8'));
        const columns = sqlite
          .prepare(
            `SELECT tables.name AS name, columns.dflt_value AS tag, tables.sql AS definition
           FROM sqlite_schema AS tables JOIN pragma_table_info(tables.name) AS columns
           WHERE tables.type = 'table' AND columns.name = 'schema_version'`
          )
          .all() as { name: string; tag: string | null; definition: string }[];
        const floorTables = sqlVersionFloorTables[_journal] ?? [];
        expect(
          columns.map(({ name }) => name),
          _journal
        ).toEqual(expect.arrayContaining(floorTables));
        for (const { name, tag, definition } of columns) {
          if (tag !== null) expect(tag, `${name}.schema_version default`).toBe('1');
          const checks = retainedTagChecks(definition);
          if (floorTables.includes(name)) {
            expect(checks, `${_journal}/${name}.schema_version CHECK`).toEqual([
              'schema_version >= 1',
            ]);
          }
          for (const check of checks) {
            expect(check, `${_journal}/${name}.schema_version CHECK`).toMatch(
              floorTables.includes(name)
                ? /^schema_version >= 1$/
                : /^(?:schema_version ={1,2} 1|1 ={1,2} schema_version)$/
            );
          }
          const table = `"${name.replaceAll('"', '""')}"`;
          const invalid = sqlite
            .prepare(`SELECT 1 FROM ${table} WHERE schema_version IS NOT 1`)
            .get();
          expect(invalid, `${name}.schema_version seed`).toBeUndefined();
        }
      } finally {
        sqlite.close();
      }
    }
  );
});

describe('storage cutover report mode', () => {
  it.each([
    ['table-partition', /^table-partition-oracle: (PASS|FAIL)\r?$/m],
    ['removed-lookup', /^removed-lookup-oracle: (FAIL|NO-HITS .+)\r?$/m],
  ] as const)('produces a %s report for the candidate source', (oracle, verdict) => {
    const report = execFileSync(process.execPath, [`scripts/storage-${oracle}-oracle.mjs`], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    });
    expect(report).toMatch(verdict);
  });
});
