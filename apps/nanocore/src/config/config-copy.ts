import { ConfigEntityKeySchema } from '@openkit/config-schema';
import type { WorkspaceCopy, WorkspaceRecords } from '../storage/workspace-copy.js';
import { ALL_S2_CONFIG_KIND_DESCRIPTORS } from './config-service.js';
import type { ConfigSqlHandle } from './config-spine-contract.js';
import { readConfigRevisionInTx } from './config-spine-sql.js';

/**
 * Workspace backup, restore, and export owner for the S2 standing configuration spine tables
 * (`config_heads`, `config_revisions`, `turn_config_refs`, and the four Workspace typed body tables).
 *
 * Ready to join into `WORKSPACE_RECORDS` alongside the Workspace SQLite migration
 * (`drizzle/workspace/0014_s2_runtime_config_spine.sql`).
 */
export const standingConfigRecords: WorkspaceRecords = {
  name: 'standing configuration',
  tables: [
    'config_heads',
    'config_revisions',
    'turn_config_refs',
    'config_knowledge_mounts',
    'config_workspace_settings_bodies',
    'config_workspace_settings_items',
    'config_workspace_data_sources',
  ],
  paths: [],
  verify: (copy: WorkspaceCopy) => {
    const readSql: ConfigSqlHandle = {
      get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
        copy.tx.get<T>(sql, ...params),
      all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
        copy.tx.all<T>(sql, ...params),
      run: () => {
        throw new Error('configCopy.verify is read-only.');
      },
    };

    const seenRevisions = new Set<string>();
    for (const row of copy.rows<{
      readonly revision_id: string;
      readonly scope_kind: string;
      readonly owner_id: string;
      readonly kind: string;
      readonly instance_id: string;
      readonly removed: number;
      readonly document_digest: string;
    }>(
      'config_revisions',
      'revision_id, scope_kind, owner_id, kind, instance_id, removed, document_digest'
    )) {
      const key = ConfigEntityKeySchema.parse({
        scopeKind: row.scope_kind,
        ownerId: row.owner_id,
        kind: row.kind,
        instanceId: row.instance_id,
      });
      if (key.scopeKind !== 'workspace' || key.ownerId !== copy.workspaceId) {
        throw new Error(`config_revisions row ${row.revision_id} belongs to another scope.`);
      }
      const descriptor = ALL_S2_CONFIG_KIND_DESCRIPTORS.get(key.kind);
      if (!descriptor) {
        throw new Error(`Unknown configuration kind ${key.kind} in config_revisions.`);
      }
      const hydrated = readConfigRevisionInTx(readSql, descriptor, key, row.revision_id);
      if (!hydrated) {
        throw new Error(`config_revisions row ${row.revision_id} could not be hydrated.`);
      }
      if (row.removed === 0) {
        if (hydrated.document === null) {
          throw new Error(`Active config_revisions row ${row.revision_id} is missing typed body.`);
        }
        const computed = descriptor.computeDocumentDigest(hydrated.document);
        if (computed !== row.document_digest) {
          throw new Error(`config_revisions row ${row.revision_id} digest mismatch.`);
        }
      }
      seenRevisions.add(row.revision_id);
    }

    for (const head of copy.rows<{
      readonly scope_kind: string;
      readonly owner_id: string;
      readonly kind: string;
      readonly instance_id: string;
      readonly revision_id: string;
    }>('config_heads', 'scope_kind, owner_id, kind, instance_id, revision_id')) {
      if (head.scope_kind !== 'workspace' || head.owner_id !== copy.workspaceId) {
        throw new Error(
          `config_heads row ${head.kind}/${head.instance_id} belongs to another scope.`
        );
      }
      if (!seenRevisions.has(head.revision_id)) {
        throw new Error(
          `config_heads row ${head.kind}/${head.instance_id} points to missing revision ${head.revision_id}.`
        );
      }
    }

    for (const ref of copy.rows<{
      readonly turn_id: string;
      readonly scope_kind: string;
      readonly owner_id: string;
      readonly kind: string;
      readonly instance_id: string;
      readonly revision_id: string;
    }>('turn_config_refs', 'turn_id, scope_kind, owner_id, kind, instance_id, revision_id')) {
      ConfigEntityKeySchema.parse({
        scopeKind: ref.scope_kind,
        ownerId: ref.owner_id,
        kind: ref.kind,
        instanceId: ref.instance_id,
      });
      if (!ref.turn_id || !ref.revision_id) {
        throw new Error('turn_config_refs row has empty turn_id or revision_id.');
      }
    }
  },
  exports: {
    rows: [
      'config_heads',
      'config_revisions',
      'turn_config_refs',
      'config_knowledge_mounts',
      'config_workspace_settings_bodies',
      'config_workspace_settings_items',
      'config_workspace_data_sources',
    ],
  },
};

const SUPPLY_SQL_TABLES = [
  'supply_versions',
  'supply_skill_inventory',
  'supply_mcp_headers',
  'supply_mcp_stdio_items',
  'supply_plugin_members',
  'supply_entries',
  'supply_revision_versions',
  'supply_pins',
  'supply_disabled_shared_mcp',
  'supply_mcp_bindings',
  'supply_connector_bindings',
  'supply_plugin_installations',
  'supply_payload_state',
  'skill_candidates',
  'skill_candidate_evidence',
] as const;

/**
 * Workspace backup, restore, and export owner for the S2 relational Supply catalog and Skill
 * candidate tables introduced alongside `drizzle/workspace/0014_s2_runtime_config_spine.sql`.
 */
export const supplyCatalogRecords: WorkspaceRecords = {
  name: 'supply catalog records',
  tables: SUPPLY_SQL_TABLES,
  paths: [],
  verify: (copy: WorkspaceCopy) => {
    for (const row of copy.rows<{ readonly definition_json: string | null }>(
      'supply_versions',
      'definition_json'
    )) {
      if (row.definition_json !== null) JSON.parse(row.definition_json);
    }
    for (const row of copy.rows<{
      readonly allowed_tools_json: string;
      readonly credential_bindings_json: string;
      readonly person_actions_json: string | null;
    }>(
      'supply_mcp_bindings',
      'allowed_tools_json, credential_bindings_json, person_actions_json'
    )) {
      JSON.parse(row.allowed_tools_json);
      JSON.parse(row.credential_bindings_json);
      if (row.person_actions_json !== null) JSON.parse(row.person_actions_json);
    }
    for (const row of copy.rows<{ readonly connection_json: string }>(
      'supply_connector_bindings',
      'connection_json'
    )) {
      JSON.parse(row.connection_json);
    }
    for (const row of copy.rows<{
      readonly selected_package_keys_json: string;
      readonly member_overrides_json: string;
    }>('supply_plugin_installations', 'selected_package_keys_json, member_overrides_json')) {
      JSON.parse(row.selected_package_keys_json);
      JSON.parse(row.member_overrides_json);
    }
    for (const row of copy.rows<{ readonly extensions_json: string | null }>(
      'skill_candidates',
      'extensions_json'
    )) {
      if (row.extensions_json !== null) JSON.parse(row.extensions_json);
    }
  },
  exports: {
    rows: SUPPLY_SQL_TABLES,
  },
};

export const configCopy: readonly WorkspaceRecords[] = [
  standingConfigRecords,
  supplyCatalogRecords,
];
