import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SECURITY_TRIGGER_TABLES,
  sqlTableDefinitions,
} from '../scripts/lib/storage-fitness-oracles.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DRIZZLE = 'apps/nanocore/drizzle';

/** Reads one repository file. */
function read(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
}

const register = read('docs/specs/20261017-retained_format_register.md');

/** Splits the SQLite authority table into rows of cells. */
function sqliteRows() {
  const section = register.split('### SQLite Authority Families')[1].split('\n### ')[0];
  return markdownRows(section);
}

/** Parses the existing register tables, preserving escaped pipes in their cells. */
function markdownRows(section) {
  return section
    .split('\n')
    .filter((line) => line.startsWith('| ') && !line.startsWith('| ---'))
    .map((line) => line.split(' | '));
}

// These rows describe a group in prose instead of spelling its SQL names.
const FAMILY_TABLES = new Map([
  [
    'Core identity, authentication and membership',
    'account session users verification workspace_registry workspace_members workspace_invitations openkit_access_tokens',
  ],
  ['Core bootstrap and default-access settings', 'server_settings'],
  ['Core permission decisions', 'permission_decisions'],
  ['Core Audit, boot Audit and Vault Audit', 'audit_events'],
  [
    'Vault reference metadata, injection plans/receipts, use and administrative Audit',
    'vault_references vault_injection_plans vault_injection_receipts vault_use_records',
  ],
  [
    'Scheduler queue, attempts, recurring history and external event joins',
    'scheduler_admission_entries scheduler_execution_attempts recurring_schedules recurring_occurrences recurring_expired_ranges',
  ],
  ['Core command receipts', 'idempotency_requests'],
  ['User command and Thread read receipts', 'idempotency_requests thread_read_receipts'],
  ['User Audit and notebook admission', 'audit_events'],
  [
    'Workspace permission, Audit and Vault use',
    'permission_decisions audit_events vault_use_records',
  ],
  ['Capability calls and Usage', 'capability_calls usage_records'],
  [
    'Pending Requests, Workspace receipts and Worker checkpoints',
    'pending_requests idempotency_requests worker_turn_checkpoints',
  ],
  [
    'Material content, revisions and Thread bindings',
    'workspace_materials workspace_material_revisions thread_material_bindings',
  ],
  [
    'Artifact Review decisions, range feedback, choices as judgements and apply lineage',
    'artifact_reviews',
  ],
  [
    'Goals, cards, immutable Plans and Task facts',
    'goals goal_cards goal_plan_versions goal_card_tasks task_turn_terminal_facts',
  ],
  ['EvidenceBundle and normalized runtime evidence metadata', 'evidence_bundles runtime_evidence'],
  [
    'Resolved Agent setup and MCP Tool-schema snapshots',
    'resolved_agent_setups mcp_tool_schema_snapshots',
  ],
  [
    'Workspace synchronization and snapshot chain',
    'staged_workspace_reviews workspace_apply_plans workspace_apply_results workspace_change_sets workspace_input_snapshots workspace_materialization_records workspace_quarantine_records workspace_reconciliation_records workspace_snapshot_collections workspace_snapshot_cursors',
  ],
  ['Generative UI presentations', 'generative_presentations'],
  [
    'Light App metadata, business data, Audit and receipts',
    'app_metadata audit_events idempotency_requests',
  ],
]);

/** Returns physical journal names declared by a location or by its journal marker. */
function rowJournals(location, marker) {
  const journals = new Set();
  const current = location.split('; predecessor')[0];
  for (const match of current.matchAll(
    /server\/((?:services|extensions)\/[\w-]+)\/state\.sqlite/gu
  ))
    journals.add(match[1]);
  if (/server\/db\/core\.sqlite|\bCore(?:\/Workspace SQLite| `|;)/u.test(current))
    journals.add('core');
  if (/\bWorkspace SQLite|\/db\/workspace\.sqlite/u.test(current)) journals.add('workspace');
  if (/\/db\/user\.sqlite/u.test(current)) journals.add('user');
  if (/\/light-apps\/[^/]+\/data\.sqlite/u.test(current)) journals.add('app');
  if (journals.size === 0) {
    for (const match of marker.matchAll(/\bJ\((?!scope\))([\w/-]+)\)/gu)) journals.add(match[1]);
  }
  return journals;
}

/** Projects table families from the existing register. */
function censusRows() {
  const security = register
    .split('### Security Program Retained Declarations')[1]
    .split('\n## ')[0];
  const rows = [...sqliteRows(), ...markdownRows(security)].map(
    ([family, location, , , marker]) => ({
      journals: rowJournals(location, marker),
      names: new Set([
        ...(FAMILY_TABLES.get(family.slice(2)) ?? '').split(' '),
        ...[
          ...`${family} ${location.split('; predecessor')[0]}`.matchAll(
            /`([a-zA-Z_][\w-]*)(?:\.[^`]+)?`|:\s+([a-zA-Z_][\w-]*)/gu
          ),
        ].map((match) => match[1] ?? match[2]),
      ]),
    })
  );
  const firstGroup = register.split('## First-Group Format Register')[1].split('\n## ')[0];
  for (const [entry, format] of markdownRows(firstGroup)) {
    if (!/^\| \d+$/u.test(entry)) continue;
    const [text, evidence = ''] = format.split('Evidence:');
    const citations = evidence.matchAll(
      /(?<![\w/-])((?:(?:services|extensions)\/[\w-]+|core|app|user|workspace))\/0000_baseline\.sql:/gu
    );
    rows.push({
      journals: new Set([...citations].map((citation) => citation[1])),
      names: new Set((text.match(/`([a-z][a-z0-9_]*)`/gu) ?? []).map((name) => name.slice(1, -1))),
    });
  }
  const target = register.split('## v0.2.0 Version Tag Inventory')[1].split('\n## ')[0];
  for (const [format, , , owner] of markdownRows(target)) {
    if (
      format === '| All six security-trigger tables' &&
      owner.startsWith('Security-trigger service')
    ) {
      rows.push({
        journals: new Set(['services/security-trigger']),
        names: new Set(SECURITY_TRIGGER_TABLES),
      });
    }
    if (
      format.startsWith('| Owner-local intent records') &&
      owner.startsWith('Server work and Communication')
    ) {
      for (const name of ['server_work_intents', 'communication_intents']) {
        if (!format.includes(`\`${name}\``)) continue;
        rows.push({
          journals: new Set([`services/${name.replace(/_intents$/u, '').replaceAll('_', '-')}`]),
          names: new Set([name]),
        });
      }
    }
  }
  return rows;
}

test('every baseline table belongs to a register family in its owner database', () => {
  const rows = censusRows();
  const findings = [];
  const files = globSync(`${DRIZZLE}/**/0000_baseline.sql`, { cwd: ROOT }).sort();
  assert.ok(files.length > 0, 'no owner baselines found');
  for (const file of files) {
    const journal = relative(DRIZZLE, dirname(file)).replaceAll('\\', '/');
    const ownerRows = rows.filter((row) => row.journals.has(journal));
    const definitions = sqlTableDefinitions(read(file));
    assert.ok(definitions.length > 0, `${file}: no table definitions found`);
    for (const { name, line } of definitions) {
      if (!ownerRows.some((row) => row.names.has(name))) {
        findings.push(`${file}:${line} INV-2/INV-15 ${name}: no table family for ${journal}`);
      }
    }
  }
  assert.ok(findings.length === 0, `\n${findings.join('\n')}`);
});

test('the retained-format register places every NanoHost baseline table in the NanoHost journal', () => {
  const directory = `${DRIZZLE}/extensions/nanohost`;
  const nanoHost = '`server/extensions/nanohost/state.sqlite`';
  const journal = JSON.parse(read(`${directory}/meta/_journal.json`));
  const tables = sqlTableDefinitions(read(`${directory}/0000_baseline.sql`))
    .map((table) => table.name)
    .sort();
  assert.equal(tables.length, 16);
  assert.deepEqual(
    journal.entries.map((entry) => [entry.idx, entry.tag]),
    [[0, '0000_baseline']]
  );
  const rows = sqliteRows().filter((cells) => cells[1].startsWith(nanoHost));
  const named = rows.flatMap((cells) => [...cells[1].matchAll(/`([a-z_]+)`/gu)].map((m) => m[1]));
  assert.deepEqual(named.slice().sort(), tables, 'each NanoHost table is registered exactly once');
  for (const cells of rows) {
    const row = cells.join(' | ');
    assert.match(row, /J\(extensions\/nanohost\)/u, cells[0]);
    assert.doesNotMatch(row, /J\(core\)|Core physical owner|remain in Core|Core-owned/u, cells[0]);
  }
  for (const cells of sqliteRows().filter((c) => !c[1].startsWith(nanoHost)))
    for (const table of tables)
      assert.ok(!cells[1].includes(`\`${table}\``), `${table} is registered outside NanoHost`);
});
