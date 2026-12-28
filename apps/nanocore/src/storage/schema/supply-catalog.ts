import { index, integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core';
import { auditEvents } from './audit-events.js';

/**
 * Immutable Supply version metadata stored once per `(family, entry_id, digest)` in C or W.
 * Preserves first origin on exact reimport, even after payload purge (S2 §4.7, R1 #3).
 */
export const supplyVersions = sqliteTable(
  'supply_versions',
  {
    family: text('family').notNull(), // 'skill' | 'mcp' | 'plugin' | 'connector' | 'light-app'
    entryId: text('entry_id').notNull(),
    digest: text('digest').notNull(),
    format: text('format').notNull(),
    createdAt: text('created_at').notNull(),
    producerKind: text('producer_kind'),
    producerId: text('producer_id'),
    publisherLabel: text('publisher_label'),
    publisherVersion: text('publisher_version'),
    baseDigest: text('base_digest'),
    parentDigest: text('parent_digest'),
    sourceLocator: text('source_locator'),
    sourceCommit: text('source_commit'),
    sourceSubpath: text('source_subpath'),
    uploadedSourceId: text('uploaded_source_id'),
    pluginVersionDigest: text('plugin_version_digest'),
    pluginMemberKey: text('plugin_member_key'),
    mcpTransportKind: text('mcp_transport_kind'), // 'http' | 'stdio'
    mcpEndpoint: text('mcp_endpoint'),
    mcpCommand: text('mcp_command'),
    mcpCwd: text('mcp_cwd'),
    mcpPackageRootDigest: text('mcp_package_root_digest'),
    definitionJson: text('definition_json'), // Light App or Connector immutable body
    schemaVersion: integer('schema_version').notNull(),
    extensionsJson: text('extensions_json'),
  },
  (table) => [primaryKey({ columns: [table.family, table.entryId, table.digest] })]
);

/** Ordered immutable file/directory inventory for one Skill version. */
export const supplySkillInventory = sqliteTable(
  'supply_skill_inventory',
  {
    entryId: text('entry_id').notNull(),
    digest: text('digest').notNull(),
    ordinal: integer('ordinal').notNull(),
    path: text('path').notNull(),
    kind: text('kind').notNull(), // 'file' | 'directory'
    executable: integer('executable').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256'),
  },
  (table) => [primaryKey({ columns: [table.entryId, table.digest, table.ordinal] })]
);

/** Validated non-secret HTTP routing headers included in one MCP version digest (R1 #2). */
export const supplyMcpHeaders = sqliteTable(
  'supply_mcp_headers',
  {
    entryId: text('entry_id').notNull(),
    digest: text('digest').notNull(),
    ordinal: integer('ordinal').notNull(),
    headerName: text('header_name').notNull(),
    headerValue: text('header_value').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.entryId, table.digest, table.ordinal] }),
    unique('supply_mcp_headers_name_unique').on(table.entryId, table.digest, table.headerName),
  ]
);

/** Ordered stdio command arguments, non-secret env, and env credential slots for one MCP version (R1 #6). */
export const supplyMcpStdioItems = sqliteTable(
  'supply_mcp_stdio_items',
  {
    entryId: text('entry_id').notNull(),
    digest: text('digest').notNull(),
    itemKind: text('item_kind').notNull(), // 'arg' | 'env' | 'env-slot'
    ordinal: integer('ordinal').notNull(),
    name: text('name').notNull(),
    value: text('value').notNull(),
  },
  (table) => [primaryKey({ columns: [table.entryId, table.digest, table.itemKind, table.ordinal] })]
);

/** Ordered package member mappings for one Plugin version. */
export const supplyPluginMembers = sqliteTable(
  'supply_plugin_members',
  {
    entryId: text('entry_id').notNull(),
    digest: text('digest').notNull(),
    ordinal: integer('ordinal').notNull(),
    packageKey: text('package_key').notNull(),
    memberKind: text('member_kind').notNull(), // 'skill' | 'mcp'
    catalogId: text('catalog_id').notNull(),
    versionDigest: text('version_digest').notNull(),
  },
  (table) => [primaryKey({ columns: [table.entryId, table.digest, table.ordinal] })]
);

/**
 * Standing Supply catalog entries per `supply.catalog/default` revision (S2 §4.7).
 * Selection references the matching `(family, entry_id, selected_digest)` in `supply_versions`.
 */
export const supplyEntries = sqliteTable(
  'supply_entries',
  {
    revisionId: text('revision_id').notNull(),
    family: text('family').notNull(),
    entryId: text('entry_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    availability: text('availability').notNull(), // 'available' | 'removed'
    displayName: text('display_name'),
    description: text('description'),
    selectedDigest: text('selected_digest'),
  },
  (table) => [
    primaryKey({ columns: [table.revisionId, table.family, table.entryId] }),
    unique('supply_entries_ordinal_unique').on(table.revisionId, table.family, table.ordinal),
  ]
);

/**
 * Revision membership binding each `supply.catalog` revision to its exact set & order of versions.
 * Guarantees adding V2 inactive never mutates V1's historical export (S2 §4.7, R1 #3).
 */
export const supplyRevisionVersions = sqliteTable(
  'supply_revision_versions',
  {
    revisionId: text('revision_id').notNull(),
    family: text('family').notNull(),
    entryId: text('entry_id').notNull(),
    digest: text('digest').notNull(),
    ordinal: integer('ordinal').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.revisionId, table.family, table.entryId, table.digest] }),
    unique('supply_rev_versions_ordinal_unique').on(
      table.revisionId,
      table.family,
      table.entryId,
      table.ordinal
    ),
  ]
);

/** Standing Skill and Light App pins per catalog revision. */
export const supplyPins = sqliteTable(
  'supply_pins',
  {
    revisionId: text('revision_id').notNull(),
    family: text('family').notNull(), // 'skill' | 'light-app'
    entryId: text('entry_id').notNull(),
    digest: text('digest').notNull(),
    pinAuditRef: text('pin_audit_ref'),
  },
  (table) => [primaryKey({ columns: [table.revisionId, table.family, table.entryId] })]
);

/** Workspace disabled shared MCP server IDs per catalog revision. */
export const supplyDisabledSharedMcp = sqliteTable(
  'supply_disabled_shared_mcp',
  {
    revisionId: text('revision_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    serverId: text('server_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.revisionId, table.serverId] }),
    unique('supply_disabled_shared_mcp_ord_unique').on(table.revisionId, table.ordinal),
  ]
);

/**
 * Standing MCP bindings per catalog revision carrying the native owner-assigned `binding_revision`
 * distinct from version digest and catalog revision (S2 §4.7, R1 #2).
 */
export const supplyMcpBindings = sqliteTable(
  'supply_mcp_bindings',
  {
    revisionId: text('revision_id').notNull(),
    entryId: text('entry_id').notNull(),
    enabled: integer('enabled').notNull(),
    timeoutMs: integer('timeout_ms').notNull(),
    schemaPolicy: text('schema_policy').notNull(),
    pinnedSchemaSnapshotId: text('pinned_schema_snapshot_id'),
    packageDataKey: text('package_data_key').notNull(),
    bindingRevision: integer('binding_revision').notNull(),
    allowedToolsJson: text('allowed_tools_json').notNull(),
    credentialBindingsJson: text('credential_bindings_json').notNull(),
    personActionsJson: text('person_actions_json'),
  },
  (table) => [primaryKey({ columns: [table.revisionId, table.entryId] })]
);

/**
 * Standing Connector bindings per catalog revision carrying the native owner-assigned
 * `binding_revision` (advances on enable, re-enable, connection change, or withdrawal; NOT on
 * source-only selection with unchanged enabled connection, R1 #2).
 */
export const supplyConnectorBindings = sqliteTable(
  'supply_connector_bindings',
  {
    revisionId: text('revision_id').notNull(),
    entryId: text('entry_id').notNull(),
    enabled: integer('enabled').notNull(),
    bindingRevision: integer('binding_revision').notNull(),
    connectionJson: text('connection_json').notNull(),
  },
  (table) => [primaryKey({ columns: [table.revisionId, table.entryId] })]
);

/** Standing Plugin installations per catalog revision. */
export const supplyPluginInstallations = sqliteTable(
  'supply_plugin_installations',
  {
    revisionId: text('revision_id').notNull(),
    pluginId: text('plugin_id').notNull(),
    versionDigest: text('version_digest').notNull(),
    selectedPackageKeysJson: text('selected_package_keys_json').notNull(),
    memberOverridesJson: text('member_overrides_json').notNull(),
  },
  (table) => [primaryKey({ columns: [table.revisionId, table.pluginId] })]
);

/**
 * Operational Workspace Skill candidates — NOT revision members; catalog rollback never rolls back
 * candidate state (S2 §4.7, R1 #3).
 */
export const skillCandidates = sqliteTable(
  'skill_candidates',
  {
    id: text('id').primaryKey(),
    entryId: text('entry_id').notNull(),
    producerKind: text('producer_kind').notNull(),
    producerId: text('producer_id').notNull(),
    submitterKind: text('submitter_kind'),
    submitterId: text('submitter_id'),
    summary: text('summary').notNull(),
    createdAt: text('created_at').notNull(),
    baseDigest: text('base_digest'),
    candidateDigest: text('candidate_digest').notNull(),
    disposition: text('disposition').notNull(), // 'proposed' | 'withdrawn' | 'rejected' | 'promoted'
    decisionAuditRef: text('decision_audit_ref').references(() => auditEvents.auditEventId),
    deciderKind: text('decider_kind'),
    deciderId: text('decider_id'),
    decidedAt: text('decided_at'),
    schemaVersion: integer('schema_version').notNull(),
    extensionsJson: text('extensions_json'),
  },
  (table) => [index('skill_candidates_entry_disposition_idx').on(table.entryId, table.disposition)]
);

/** Ordered evidence references attached to one operational Skill candidate. */
export const skillCandidateEvidence = sqliteTable(
  'skill_candidate_evidence',
  {
    candidateId: text('candidate_id')
      .notNull()
      .references(() => skillCandidates.id),
    ordinal: integer('ordinal').notNull(),
    evidenceRef: text('evidence_ref').notNull(),
  },
  (table) => [primaryKey({ columns: [table.candidateId, table.ordinal] })]
);

/**
 * Operational Skill payload disposition outside immutable version metadata and exports (S2 §4.7, R1 #3).
 * Distinguishes proved authorized purge (`purged`) from damaged/missing bytes (`retained` with missing tree).
 */
export const supplyPayloadState = sqliteTable(
  'supply_payload_state',
  {
    entryId: text('entry_id').notNull(),
    digest: text('digest').notNull(),
    contentState: text('content_state').notNull(), // 'retained' | 'purged'
    purgedAt: text('purged_at'),
    purgeAuditRef: text('purge_audit_ref').references(() => auditEvents.auditEventId),
    schemaVersion: integer('schema_version').notNull(),
    extensionsJson: text('extensions_json'),
  },
  (table) => [primaryKey({ columns: [table.entryId, table.digest] })]
);
