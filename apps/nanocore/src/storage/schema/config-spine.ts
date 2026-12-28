import { sql } from 'drizzle-orm';
import {
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { auditEvents } from './audit-events.js';
import { permissionDecisions } from './permission-decisions.js';

/** Closed origin branch of an immutable standing configuration revision (S2 §4.6). */
export type ConfigRevisionOrigin = 'shipped-defaults' | 'admitted-import' | 'publication';

/**
 * Unified standing configuration revision log across C (`server`), W (`workspace`), and U (`user`).
 * Target of Sprint C's revision spine keyed by `K = (scope_kind, owner_id, kind, instance_id)`.
 * Every published standing revision is immutable and kept for the life of its owning scope.
 */
export const configRevisions = sqliteTable(
  'config_revisions',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    predecessorId: text('predecessor_id'),
    documentDigest: text('document_digest').notNull(),
    documentVersion: integer('document_version').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    origin: text('origin').$type<ConfigRevisionOrigin>().notNull(),
    proposerKind: text('proposer_kind'),
    proposerId: text('proposer_id'),
    proposerResponsibleUserId: text('proposer_responsible_user_id'),
    reason: text('reason'),
    decisionId: text('decision_id').references(() => permissionDecisions.decisionId),
    auditEventId: text('audit_event_id')
      .notNull()
      .references(() => auditEvents.auditEventId),
    publishedAt: text('published_at').notNull(),
    targetGeneration: text('target_generation').notNull(),
    requestKey: text('request_key'),
    inputHash: text('input_hash'),
    approvedCandidateId: text('approved_candidate_id'),
    rollbackSourceRevisionId: text('rollback_source_revision_id'),
    removed: integer('removed').notNull(),
    extensionsJson: text('extensions_json'),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.ownerId, table.kind, table.instanceId, table.revisionId],
    }),
    uniqueIndex('config_revisions_unique_initial_idx')
      .on(table.scopeKind, table.ownerId, table.kind, table.instanceId)
      .where(sql`${table.predecessorId} IS NULL`),
    uniqueIndex('config_revisions_request_key_idx')
      .on(table.scopeKind, table.ownerId, table.kind, table.instanceId, table.requestKey)
      .where(sql`${table.requestKey} IS NOT NULL`),
    uniqueIndex('config_revisions_decision_idx')
      .on(table.decisionId)
      .where(sql`${table.decisionId} IS NOT NULL`),
    index('config_revisions_history_idx').on(
      table.scopeKind,
      table.ownerId,
      table.kind,
      table.instanceId,
      table.publishedAt,
      table.revisionId
    ),
  ]
);

/**
 * Single active head selector per `(scope_kind, owner_id, kind, instance_id)`.
 * Dependent selector only — no independent extension body or mutable status column.
 */
export const configHeads = sqliteTable(
  'config_heads',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scopeKind, table.ownerId, table.kind, table.instanceId] }),
    foreignKey({
      columns: [table.scopeKind, table.ownerId, table.kind, table.instanceId, table.revisionId],
      foreignColumns: [
        configRevisions.scopeKind,
        configRevisions.ownerId,
        configRevisions.kind,
        configRevisions.instanceId,
        configRevisions.revisionId,
      ],
    }),
  ]
);

/** Typed root body for `server.runtime/default` (C). */
export const configServerRuntimeBodies = sqliteTable(
  'config_server_runtime_bodies',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    authSignupEnabled: integer('auth_signup_enabled'),
    authTrustedProxyHops: integer('auth_trusted_proxy_hops'),
    fileReserveBytes: integer('file_reserve_bytes'),
    publicBaseUrl: text('public_base_url'),
    defaultAgentId: text('default_agent_id'),
    workCaptureValue: text('work_capture_value'),
    workCaptureNativeLogMaxBytes: integer('work_capture_native_log_max_bytes'),
    nanohostMaxSandboxes: integer('nanohost_max_sandboxes'),
    nanohostMaxActiveTurnsPerSandbox: integer('nanohost_max_active_turns_per_sandbox'),
    appUpdateHost: text('app_update_host'),
    appUpdatePort: integer('app_update_port'),
    appUpdateUser: text('app_update_user'),
    appUpdateIdentityFile: text('app_update_identity_file'),
    appUpdateKnownHostsFile: text('app_update_known_hosts_file'),
    securityJson: text('security_json'),
    knowledgeMaintenanceJson: text('knowledge_maintenance_json'),
    requiredFeaturesJson: text('required_features_json'),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.ownerId, table.kind, table.instanceId, table.revisionId],
    }),
  ]
);

/** Ordered CORS origins for `server.runtime/default`. */
export const configServerRuntimeCorsOrigins = sqliteTable(
  'config_server_runtime_cors_origins',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    origin: text('origin').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.ordinal,
      ],
    }),
    unique('config_server_runtime_cors_origin_unique').on(
      table.scopeKind,
      table.ownerId,
      table.kind,
      table.instanceId,
      table.revisionId,
      table.origin
    ),
  ]
);

/** Shared typed Knowledge mounts table for `server.runtime`, `workspace.settings`, and `user.preferences`. */
export const configKnowledgeMounts = sqliteTable(
  'config_knowledge_mounts',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    mountName: text('mount_name').notNull(),
    backend: text('backend').notNull(),
    namespace: text('namespace').notNull(),
    rootPath: text('root_path').notNull(),
    isDefault: integer('is_default').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.ordinal,
      ],
    }),
    unique('config_knowledge_mounts_name_unique').on(
      table.scopeKind,
      table.ownerId,
      table.kind,
      table.instanceId,
      table.revisionId,
      table.mountName
    ),
  ]
);

/** Typed root body for `gateway/default` (C). */
export const configGatewayBodies = sqliteTable(
  'config_gateway_bodies',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    enabled: integer('enabled').notNull(),
    defaultLogicalModelId: text('default_logical_model_id'),
    titleLogicalModelId: text('title_logical_model_id'),
    transcriptionAutoFailover: integer('transcription_auto_failover'),
    requiredFeaturesJson: text('required_features_json').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.ownerId, table.kind, table.instanceId, table.revisionId],
    }),
  ]
);

/** Ordered logical models for `gateway/default`. */
export const configGatewayLogicalModels = sqliteTable(
  'config_gateway_logical_models',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    logicalModelId: text('logical_model_id').notNull(),
    displayName: text('display_name').notNull(),
    routingStrategy: text('routing_strategy'),
    routingPick: text('routing_pick'),
    compactThreshold: integer('compact_threshold').notNull(),
    routesMode: text('routes_mode').notNull(), // 'preset' | 'explicit'
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.ordinal,
      ],
    }),
    unique('config_gateway_logical_models_id_unique').on(
      table.scopeKind,
      table.ownerId,
      table.kind,
      table.instanceId,
      table.revisionId,
      table.logicalModelId
    ),
  ]
);

/** Ordered route members for chat logical models and speech transcription. */
export const configGatewayRouteMembers = sqliteTable(
  'config_gateway_route_members',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    ownerSection: text('owner_section').notNull(), // 'chat' | 'transcription'
    logicalModelId: text('logical_model_id').notNull(), // '' for transcription
    ordinal: integer('ordinal').notNull(),
    memberId: text('member_id').notNull(),
    memberKind: text('member_kind').notNull(), // 'concrete' | 'logical'
    providerProfileId: text('provider_profile_id'),
    providerModel: text('provider_model'),
    targetLogicalModelId: text('target_logical_model_id'),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.ownerSection,
        table.logicalModelId,
        table.ordinal,
      ],
    }),
  ]
);

/** Ordered static provider access shapes for `gateway/default`. */
export const configGatewayAccessShapes = sqliteTable(
  'config_gateway_access_shapes',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    shapeId: text('shape_id').notNull(),
    shapeJson: text('shape_json').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.ordinal,
      ],
    }),
    unique('config_gateway_access_shapes_id_unique').on(
      table.scopeKind,
      table.ownerId,
      table.kind,
      table.instanceId,
      table.revisionId,
      table.shapeId
    ),
  ]
);

/** Ordered tier entries for `model-presets/default`. */
export const configModelPresetEntries = sqliteTable(
  'config_model_preset_entries',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    tier: text('tier').notNull(),
    ordinal: integer('ordinal').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.tier,
        table.ordinal,
      ],
    }),
  ]
);

/** Model metadata entries for `model-catalog/default`. */
export const configModelCatalogEntries = sqliteTable(
  'config_model_catalog_entries',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    providerKey: text('provider_key').notNull(),
    modelKey: text('model_key').notNull(),
    family: text('family'),
    contextLimit: integer('context_limit'),
    outputLimit: integer('output_limit'),
    metadataJson: text('metadata_json').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.providerKey,
        table.modelKey,
      ],
    }),
  ]
);

/** Typed root body for `provider/<id>` (v2, credentialSource lifted to core columns). */
export const configProviderBodies = sqliteTable(
  'config_provider_bodies',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    providerId: text('provider_id').notNull(),
    providerKind: text('provider_kind').notNull(),
    category: text('category'),
    vendor: text('vendor'),
    displayName: text('display_name').notNull(),
    baseUrl: text('base_url'),
    defaultModel: text('default_model'),
    credentialSourceKind: text('credential_source_kind').notNull(), // 'none' | 'vault-key' | 'subscription' | 'local-backend'
    secretRef: text('secret_ref'),
    subscriptionProviderId: text('subscription_provider_id'),
    subscriptionSlotId: text('subscription_slot_id'),
    localBackendId: text('local_backend_id'),
    requiredFeaturesJson: text('required_features_json'),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.ownerId, table.kind, table.instanceId, table.revisionId],
    }),
  ]
);

/** Ordered models and optional metadata overrides for `provider/<id>`. */
export const configProviderModels = sqliteTable(
  'config_provider_models',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    modelId: text('model_id').notNull(),
    metadataJson: text('metadata_json'),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.ordinal,
      ],
    }),
    unique('config_provider_models_id_unique').on(
      table.scopeKind,
      table.ownerId,
      table.kind,
      table.instanceId,
      table.revisionId,
      table.modelId
    ),
  ]
);

/** Standing preference body for `subscription/<pair>` (operational status lives in `provider_subscription_accounts`). */
export const configSubscriptionBodies = sqliteTable(
  'config_subscription_bodies',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    subscriptionProviderId: text('subscription_provider_id').notNull(),
    accountSlotId: text('account_slot_id').notNull(),
    displayName: text('display_name'),
    codexAutoUseWeeklyReset: integer('codex_auto_use_weekly_reset'),
    codexAutoUseExpiringReset: integer('codex_auto_use_expiring_reset'),
    codexUseCredits: integer('codex_use_credits'),
    requiredFeaturesJson: text('required_features_json'),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.ownerId, table.kind, table.instanceId, table.revisionId],
    }),
  ]
);

/** Standing backend body for `local-ai/<backend>`. */
export const configLocalAiBodies = sqliteTable(
  'config_local_ai_bodies',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    backendId: text('backend_id').notNull(),
    enabled: integer('enabled').notNull(),
    selectedModelId: text('selected_model_id').notNull(),
    threads: integer('threads').notNull(),
    licenseAcceptedAt: text('license_accepted_at').notNull(),
    licenseAcceptedByUserId: text('license_accepted_by_user_id'),
    licenseModelId: text('license_model_id').notNull(),
    licenseTermsDigest: text('license_terms_digest'),
    requiredFeaturesJson: text('required_features_json'),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.ownerId, table.kind, table.instanceId, table.revisionId],
    }),
  ]
);

/** Standing Agent body for `agent/<id>` (v2, fixed Worker shim, no open control maps). */
export const configAgentBodies = sqliteTable(
  'config_agent_bodies',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    agentId: text('agent_id').notNull(),
    displayName: text('display_name').notNull(),
    defaultProfileId: text('default_profile_id'),
    preferredLogicalModelId: text('preferred_logical_model_id').notNull(),
    reasoningEffort: text('reasoning_effort'),
    allowedModelsAll: integer('allowed_models_all').notNull(),
    runtimeAdapter: text('runtime_adapter').notNull(),
    runtimeKind: text('runtime_kind').notNull(),
    runtimeVersion: text('runtime_version'),
    runtimeImageKind: text('runtime_image_kind').notNull(),
    runtimeImageRef: text('runtime_image_ref'),
    runtimeImagePullPolicy: text('runtime_image_pull_policy'),
    runtimeImageBuildJson: text('runtime_image_build_json'),
    runtimeEnvironmentJson: text('runtime_environment_json'),
    sandboxJson: text('sandbox_json'),
    workspaceJson: text('workspace_json'),
    requiredFeaturesJson: text('required_features_json'),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.ownerId, table.kind, table.instanceId, table.revisionId],
    }),
  ]
);

/** Ordered child rows for `agent/<id>` (binaries, allowed models, profiles, skills, MCP refs). */
export const configAgentItems = sqliteTable(
  'config_agent_items',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    itemKind: text('item_kind').notNull(), // 'binary' | 'allowed-model' | 'profile' | 'skill' | 'mcp'
    ordinal: integer('ordinal').notNull(),
    itemId: text('item_id').notNull(),
    detailJson: text('detail_json'),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.itemKind,
        table.ordinal,
      ],
    }),
  ]
);

/** Standing body for `internal-roles/default`. */
export const configInternalRolesBodies = sqliteTable(
  'config_internal_roles_bodies',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    defaultLogicalModelId: text('default_logical_model_id'),
    requiredFeaturesJson: text('required_features_json'),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.ownerId, table.kind, table.instanceId, table.revisionId],
    }),
  ]
);

/** Ordered profiles for `internal-roles/default`. */
export const configInternalRoleProfiles = sqliteTable(
  'config_internal_role_profiles',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    profileId: text('profile_id').notNull(),
    roleId: text('role_id').notNull(),
    preferredLogicalModelId: text('preferred_logical_model_id'),
    reasoningEffort: text('reasoning_effort'),
    maxModelTurns: integer('max_model_turns').notNull(),
    maxToolCalls: integer('max_tool_calls').notNull(),
    deadlineMs: integer('deadline_ms').notNull(),
    compatibleModelsJson: text('compatible_models_json').notNull(),
    requiredCapabilitiesJson: text('required_capabilities_json').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.ordinal,
      ],
    }),
    unique('config_internal_role_profiles_id_unique').on(
      table.scopeKind,
      table.ownerId,
      table.kind,
      table.instanceId,
      table.revisionId,
      table.profileId
    ),
  ]
);

/** Standing body for `workspace.settings/default` (W, v2; name/policy/KB ID excluded). */
export const configWorkspaceSettingsBodies = sqliteTable(
  'config_workspace_settings_bodies',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    channels: text('channels'), // null = allowed, 'off' = refused
    hasDefaultAgentId: integer('has_default_agent_id').notNull(),
    defaultAgentId: text('default_agent_id'),
    workCaptureValue: text('work_capture_value'),
    workCaptureTasksJson: text('work_capture_tasks_json'),
    knowledgeMaintenanceJson: text('knowledge_maintenance_json'),
    assistantRepoInspectionEnabled: integer('assistant_repo_inspection_enabled').notNull(),
    requiredFeaturesJson: text('required_features_json'),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.ownerId, table.kind, table.instanceId, table.revisionId],
    }),
  ]
);

/** Ordered child rows for `workspace.settings/default` (agents, roles, roots, assistant skills/excludes). */
export const configWorkspaceSettingsItems = sqliteTable(
  'config_workspace_settings_items',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    itemKind: text('item_kind').notNull(), // 'agent' | 'internal-role' | 'root' | 'assistant-skill' | 'repo-exclude'
    ordinal: integer('ordinal').notNull(),
    itemId: text('item_id').notNull(),
    detailJson: text('detail_json'),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.itemKind,
        table.ordinal,
      ],
    }),
  ]
);

/** Ordered typed data sources for `workspace.data-sources/default` (W, v2; required displayName & core repository). */
export const configWorkspaceDataSources = sqliteTable(
  'config_workspace_data_sources',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    sourceId: text('source_id').notNull(),
    sourceKind: text('source_kind').notNull(),
    displayName: text('display_name').notNull(),
    access: text('access').notNull(),
    sensitivity: text('sensitivity').notNull(),
    vaultGrantRef: text('vault_grant_ref'),
    status: text('status').notNull(),
    locatorJson: text('locator_json').notNull(),
    allowedSlotKindsJson: text('allowed_slot_kinds_json').notNull(),
    repoRole: text('repo_role'),
    repoDefaultBranch: text('repo_default_branch'),
    repoWorktreeMode: text('repo_worktree_mode'),
    syncOptionsJson: text('sync_options_json'),
    requiredFeaturesJson: text('required_features_json').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.ordinal,
      ],
    }),
    unique('config_workspace_data_sources_id_unique').on(
      table.scopeKind,
      table.ownerId,
      table.kind,
      table.instanceId,
      table.revisionId,
      table.sourceId
    ),
  ]
);

/** Standing body for `user.preferences/default` (U). */
export const configUserPreferencesBodies = sqliteTable(
  'config_user_preferences_bodies',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    knowledgeMaintenanceJson: text('knowledge_maintenance_json'),
    requiredFeaturesJson: text('required_features_json'),
  },
  (table) => [
    primaryKey({
      columns: [table.scopeKind, table.ownerId, table.kind, table.instanceId, table.revisionId],
    }),
  ]
);

/** Ordered per-Workspace preference rows for `user.preferences/default` (U). */
export const configUserWorkspacePreferences = sqliteTable(
  'config_user_workspace_preferences',
  {
    scopeKind: text('scope_kind').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    instanceId: text('instance_id').notNull(),
    revisionId: text('revision_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    workspaceId: text('workspace_id').notNull(),
    agentId: text('agent_id'),
    profileId: text('profile_id'),
    logicalModelId: text('logical_model_id'),
    internalRolesJson: text('internal_roles_json').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.scopeKind,
        table.ownerId,
        table.kind,
        table.instanceId,
        table.revisionId,
        table.ordinal,
      ],
    }),
    unique('config_user_workspace_prefs_ws_unique').on(
      table.scopeKind,
      table.ownerId,
      table.kind,
      table.instanceId,
      table.revisionId,
      table.workspaceId
    ),
  ]
);
