import {
  AGENT_CONNECTORS_FEATURE,
  type AgentConfigV2,
  AgentConfigV2Schema,
  CONFIG_KIND_METADATA,
  type ConfigActivationHorizon,
  type ConfigEntityKey,
  type ConfigKindId,
  type GatewayConfigV1,
  GatewayConfigV1Schema,
  type InternalRolesConfigV1,
  InternalRolesConfigV1WriteSchema,
  isGatewayLogicalRouteMember,
  type LocalAiBackendConfigV1,
  LocalAiBackendConfigV1Schema,
  type ModelCatalogConfigV1,
  ModelCatalogConfigV1Schema,
  type ModelPresetsConfigV1,
  ModelPresetsConfigV1Schema,
  type ProviderConfigV2,
  ProviderConfigV2Schema,
  type ServerRuntimeConfigV1,
  ServerRuntimeConfigV1Schema,
  type SubscriptionAccountConfigV1,
  SubscriptionAccountConfigV1Schema,
  type UserPreferencesConfigV1,
  UserPreferencesConfigV1Schema,
  type WorkspaceDataSourcesConfigV2,
  WorkspaceDataSourcesConfigV2Schema,
  type WorkspaceSettingsConfigV2,
  WorkspaceSettingsConfigV2Schema,
} from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import { canonicalJsonText } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { z } from 'zod';
import { OperationError } from '../operation-error-core.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import {
  type ConfigExtensionWarning,
  type ConfigFieldHorizon,
  type ConfigKindDescriptor,
  type ConfigPolicyAuthorizer,
  type ConfigSemanticDiff,
  type ConfigSqlHandle,
  type ConfigStoredRevision,
  collectExtensionWarnings,
  computeCanonicalDocumentDigest,
  formatCanonicalConfigExport,
  parseStrictConfigJsonc,
} from './config-spine-contract.js';
import { publishConfigRevisionInTx, readConfigHeadInTx } from './config-spine-sql.js';
import { formatZodIssueJsonPath } from './model-presets.js';

function formatDescriptorZodError(kind: ConfigKindId, error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return `Invalid ${kind} configuration.`;
  const jsonPath = formatZodIssueJsonPath(first);
  return `Invalid ${kind} configuration at ${jsonPath}: ${first.message}`;
}

function diffTopLevelKeys(
  base: Record<string, unknown> | null,
  next: Record<string, unknown> | null
): string[] {
  const keys = new Set<string>([...Object.keys(base ?? {}), ...Object.keys(next ?? {})]);
  const changed: string[] = [];
  for (const key of [...keys].sort()) {
    if (key === 'schemaVersion') continue;
    const prevVal = base ? base[key] : undefined;
    const nextVal = next ? next[key] : undefined;
    if (
      canonicalJsonText(prevVal ?? null) !== canonicalJsonText(nextVal ?? null) ||
      (prevVal === undefined) !== (nextVal === undefined)
    ) {
      changed.push(key);
    }
  }
  return changed;
}

function mapFieldHorizons(
  changedPaths: readonly string[],
  fieldMap: Readonly<Record<string, ConfigActivationHorizon>>,
  fallback: ConfigActivationHorizon
): ConfigFieldHorizon[] {
  return changedPaths.map((fieldPath) => ({
    fieldPath,
    horizon: fieldMap[fieldPath] ?? fallback,
  }));
}

function writeKnowledgeMountsInTx(
  tx: ConfigSqlHandle,
  key: ConfigEntityKey,
  revisionId: string,
  mounts:
    | readonly {
        readonly name: string;
        readonly backend: string;
        readonly knowledgeBaseId: string;
        readonly root: string;
        readonly default?: boolean | undefined;
      }[]
    | undefined
): void {
  if (!mounts) return;
  for (const [ordinal, mount] of mounts.entries()) {
    tx.run(
      `INSERT INTO config_knowledge_mounts (
         scope_kind, owner_id, kind, instance_id, revision_id,
         ordinal, mount_name, backend, namespace, root_path, is_default
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId,
      ordinal,
      mount.name,
      mount.backend,
      mount.knowledgeBaseId,
      mount.root,
      mount.default ? 1 : 0
    );
  }
}

function readKnowledgeMountsInTx(
  tx: ConfigSqlHandle,
  key: ConfigEntityKey,
  revisionId: string
):
  | Array<{
      name: string;
      backend: string;
      knowledgeBaseId: string;
      root: string;
      default: boolean;
    }>
  | undefined {
  const rows = tx.all<{
    mount_name: string;
    backend: string;
    namespace: string;
    root_path: string;
    is_default: number;
  }>(
    `SELECT mount_name, backend, namespace, root_path, is_default
     FROM config_knowledge_mounts
     WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
     ORDER BY ordinal ASC`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
    revisionId
  );
  if (rows.length === 0) return undefined;
  return rows.map((row) => ({
    name: row.mount_name,
    backend: row.backend,
    knowledgeBaseId: row.namespace,
    root: row.root_path,
    default: row.is_default === 1,
  }));
}

function readRevisionExtensionsInTx(
  tx: ConfigSqlHandle,
  key: ConfigEntityKey,
  revisionId: string
): Record<string, unknown> | undefined {
  const row = tx.get<{ extensions_json: string | null }>(
    `SELECT extensions_json FROM config_revisions
     WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
    revisionId
  );
  if (!row?.extensions_json) return undefined;
  return JSON.parse(row.extensions_json) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 1. server.runtime descriptor (C)
// ---------------------------------------------------------------------------

const SERVER_RUNTIME_HORIZONS: Readonly<Record<string, ConfigActivationHorizon>> = {
  auth: 'immediate',
  server: 'immediate',
  security: 'immediate',
  nanohost: 'sandbox-quiescence',
  defaults: 'turn-admission',
  workDataCapture: 'turn-admission',
  appUpdate: 'immediate',
  knowledgeMounts: 'turn-admission',
  knowledgeMaintenance: 'immediate',
};

export const serverRuntimeKindDescriptor: ConfigKindDescriptor<
  'server.runtime',
  ServerRuntimeConfigV1
> = {
  kind: 'server.runtime',
  ownerModule: 'Entry',
  ...CONFIG_KIND_METADATA['server.runtime'],
  parseDocument(raw) {
    const parsed = ServerRuntimeConfigV1Schema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'Invalid server.runtime document.',
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'authority');
    const rawDoc = parsed.data;
    const auth =
      rawDoc.auth?.signup?.enabled !== undefined || rawDoc.auth?.trustedProxyHops !== undefined
        ? {
            ...(rawDoc.auth.signup?.enabled !== undefined
              ? { signup: { enabled: rawDoc.auth.signup.enabled } }
              : {}),
            ...(rawDoc.auth.trustedProxyHops !== undefined
              ? { trustedProxyHops: rawDoc.auth.trustedProxyHops }
              : {}),
          }
        : undefined;
    const corsOrigins = rawDoc.server?.cors?.origins;
    const server =
      rawDoc.server?.fileReserveBytes !== undefined ||
      rawDoc.server?.publicBaseUrl !== undefined ||
      (corsOrigins !== undefined && corsOrigins.length > 0)
        ? {
            ...(rawDoc.server?.fileReserveBytes !== undefined
              ? { fileReserveBytes: rawDoc.server.fileReserveBytes }
              : {}),
            ...(rawDoc.server?.publicBaseUrl !== undefined
              ? { publicBaseUrl: rawDoc.server.publicBaseUrl }
              : {}),
            ...(corsOrigins !== undefined && corsOrigins.length > 0
              ? { cors: { origins: corsOrigins } }
              : {}),
          }
        : undefined;
    const defaults =
      rawDoc.defaults?.defaultAgentId !== undefined
        ? { defaultAgentId: rawDoc.defaults.defaultAgentId }
        : undefined;
    const nanohost =
      rawDoc.nanohost?.maxSandboxes !== undefined ||
      rawDoc.nanohost?.maxActiveTurnsPerSandbox !== undefined
        ? {
            ...(rawDoc.nanohost.maxSandboxes !== undefined
              ? { maxSandboxes: rawDoc.nanohost.maxSandboxes }
              : {}),
            ...(rawDoc.nanohost.maxActiveTurnsPerSandbox !== undefined
              ? { maxActiveTurnsPerSandbox: rawDoc.nanohost.maxActiveTurnsPerSandbox }
              : {}),
          }
        : undefined;
    const {
      auth: _rawAuth,
      server: _rawServer,
      defaults: _rawDefaults,
      nanohost: _rawNanohost,
      ...restDoc
    } = rawDoc;
    const document: ServerRuntimeConfigV1 = {
      ...restDoc,
      ...(auth !== undefined ? { auth } : {}),
      ...(server !== undefined ? { server } : {}),
      ...(defaults !== undefined ? { defaults } : {}),
      ...(nanohost !== undefined ? { nanohost } : {}),
    };
    return { document, warnings };
  },
  formatExportText: formatCanonicalConfigExport,
  computeDocumentDigest: (doc) => computeCanonicalDocumentDigest('server.runtime', 1, doc),
  diff({ base, next }) {
    const changedPaths = diffTopLevelKeys(
      base as Record<string, unknown> | null,
      next as Record<string, unknown> | null
    );
    const horizons = mapFieldHorizons(changedPaths, SERVER_RUNTIME_HORIZONS, 'immediate');
    const widening =
      (base?.auth?.signup?.enabled !== true && next?.auth?.signup?.enabled === true) ||
      (base?.nanohost?.maxSandboxes !== undefined &&
        next?.nanohost?.maxSandboxes !== undefined &&
        next.nanohost.maxSandboxes > base.nanohost.maxSandboxes);
    return {
      changedPaths,
      horizons,
      widening,
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, key, revisionId, doc) {
    tx.run(
      `INSERT INTO config_server_runtime_bodies (
         scope_kind, owner_id, kind, instance_id, revision_id,
         auth_signup_enabled, auth_trusted_proxy_hops,
         file_reserve_bytes, public_base_url, default_agent_id,
         work_capture_value, work_capture_native_log_max_bytes,
         nanohost_max_sandboxes, nanohost_max_active_turns_per_sandbox,
         app_update_host, app_update_port, app_update_user,
         app_update_identity_file, app_update_known_hosts_file,
         security_json, knowledge_maintenance_json, required_features_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId,
      doc.auth?.signup?.enabled === undefined ? null : doc.auth.signup.enabled ? 1 : 0,
      doc.auth?.trustedProxyHops ?? null,
      doc.server?.fileReserveBytes ?? null,
      doc.server?.publicBaseUrl ?? null,
      doc.defaults?.defaultAgentId ?? null,
      doc.workDataCapture?.value ?? null,
      doc.workDataCapture?.nativeLogMaxBytes ?? null,
      doc.nanohost?.maxSandboxes ?? null,
      doc.nanohost?.maxActiveTurnsPerSandbox ?? null,
      doc.appUpdate?.host ?? null,
      doc.appUpdate?.port ?? null,
      doc.appUpdate?.user ?? null,
      doc.appUpdate?.identityFile ?? null,
      doc.appUpdate?.knownHostsFile ?? null,
      doc.security ? canonicalJsonText(doc.security) : null,
      doc.knowledgeMaintenance ? canonicalJsonText(doc.knowledgeMaintenance) : null,
      doc.requiredFeatures ? canonicalJsonText(doc.requiredFeatures) : null
    );
    for (const [ordinal, origin] of (doc.server?.cors?.origins ?? []).entries()) {
      tx.run(
        `INSERT INTO config_server_runtime_cors_origins (
           scope_kind, owner_id, kind, instance_id, revision_id, ordinal, origin
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        key.scopeKind,
        key.ownerId,
        key.kind,
        key.instanceId,
        revisionId,
        ordinal,
        origin
      );
    }
    writeKnowledgeMountsInTx(tx, key, revisionId, doc.knowledgeMounts);
  },
  readBodyInTx(tx, key, revisionId) {
    const row = tx.get<Record<string, unknown>>(
      `SELECT * FROM config_server_runtime_bodies
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    if (!row) {
      throw new OperationError(
        'recovery_required',
        `Missing server.runtime body for revision ${revisionId}.`,
        503
      );
    }
    const corsRows = tx.all<{ origin: string }>(
      `SELECT origin FROM config_server_runtime_cors_origins
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
       ORDER BY ordinal ASC`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    const mounts = readKnowledgeMountsInTx(tx, key, revisionId);
    const extensions = readRevisionExtensionsInTx(tx, key, revisionId);
    const auth: Record<string, unknown> = {};
    if (row.auth_signup_enabled !== null) auth.signup = { enabled: row.auth_signup_enabled === 1 };
    if (row.auth_trusted_proxy_hops !== null) auth.trustedProxyHops = row.auth_trusted_proxy_hops;
    const server: Record<string, unknown> = {};
    if (row.file_reserve_bytes !== null) server.fileReserveBytes = row.file_reserve_bytes;
    if (row.public_base_url !== null) server.publicBaseUrl = row.public_base_url;
    if (corsRows.length > 0) server.cors = { origins: corsRows.map((r) => r.origin) };
    const nanohost: Record<string, unknown> = {};
    if (row.nanohost_max_sandboxes !== null) nanohost.maxSandboxes = row.nanohost_max_sandboxes;
    if (row.nanohost_max_active_turns_per_sandbox !== null) {
      nanohost.maxActiveTurnsPerSandbox = row.nanohost_max_active_turns_per_sandbox;
    }
    const rawDoc: Record<string, unknown> = {
      schemaVersion: 1,
      ...(row.required_features_json
        ? { requiredFeatures: JSON.parse(String(row.required_features_json)) }
        : {}),
      ...(extensions ? { extensions } : {}),
      ...(Object.keys(auth).length > 0 ? { auth } : {}),
      ...(Object.keys(server).length > 0 ? { server } : {}),
      ...(row.default_agent_id !== null
        ? { defaults: { defaultAgentId: row.default_agent_id } }
        : {}),
      ...(row.work_capture_value !== null
        ? {
            workDataCapture: {
              value: row.work_capture_value,
              nativeLogMaxBytes: row.work_capture_native_log_max_bytes,
            },
          }
        : {}),
      ...(row.security_json ? { security: JSON.parse(String(row.security_json)) } : {}),
      ...(row.app_update_host !== null
        ? {
            appUpdate: {
              host: row.app_update_host,
              port: row.app_update_port,
              user: row.app_update_user,
              identityFile: row.app_update_identity_file,
              knownHostsFile: row.app_update_known_hosts_file,
            },
          }
        : {}),
      ...(Object.keys(nanohost).length > 0 ? { nanohost } : {}),
      ...(mounts ? { knowledgeMounts: mounts } : {}),
      ...(row.knowledge_maintenance_json
        ? { knowledgeMaintenance: JSON.parse(String(row.knowledge_maintenance_json)) }
        : {}),
    };
    return ServerRuntimeConfigV1Schema.parse(rawDoc);
  },
};

// ---------------------------------------------------------------------------
// 2. gateway descriptor (C)
// ---------------------------------------------------------------------------

export const gatewayKindDescriptor: ConfigKindDescriptor<'gateway', GatewayConfigV1> = {
  kind: 'gateway',
  ownerModule: 'Gateway',
  ...CONFIG_KIND_METADATA.gateway,
  parseDocument(raw) {
    const parsed = GatewayConfigV1Schema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        formatDescriptorZodError('gateway', parsed.error),
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'authority');
    return { document: parsed.data, warnings };
  },
  formatExportText: formatCanonicalConfigExport,
  computeDocumentDigest: (doc) => computeCanonicalDocumentDigest('gateway', 1, doc),
  diff({ base, next }) {
    const changedPaths = diffTopLevelKeys(
      base as Record<string, unknown> | null,
      next as Record<string, unknown> | null
    );
    const horizons = mapFieldHorizons(
      changedPaths,
      {
        enabled: 'immediate',
        providerAccessShapes: 'immediate',
        logicalModels: 'turn-admission',
        defaultLogicalModelId: 'turn-admission',
        titleLogicalModelId: 'turn-admission',
        transcription: 'turn-admission',
      },
      'turn-admission'
    );
    return {
      changedPaths,
      horizons,
      widening: changedPaths.includes('providerAccessShapes'),
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, key, revisionId, doc) {
    tx.run(
      `INSERT INTO config_gateway_bodies (
         scope_kind, owner_id, kind, instance_id, revision_id,
         enabled, default_logical_model_id, title_logical_model_id,
         transcription_auto_failover, required_features_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId,
      doc.enabled ? 1 : 0,
      doc.defaultLogicalModelId ?? null,
      doc.titleLogicalModelId ?? null,
      doc.transcription?.routing?.autoFailover === undefined
        ? null
        : doc.transcription.routing.autoFailover
          ? 1
          : 0,
      canonicalJsonText(doc.requiredFeatures ?? [])
    );
    for (const [ordinal, model] of doc.logicalModels.entries()) {
      tx.run(
        `INSERT INTO config_gateway_logical_models (
           scope_kind, owner_id, kind, instance_id, revision_id,
           ordinal, logical_model_id, display_name, routing_strategy, routing_pick,
           compact_threshold, routes_mode
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        key.scopeKind,
        key.ownerId,
        key.kind,
        key.instanceId,
        revisionId,
        ordinal,
        model.id,
        model.displayName,
        model.routing?.strategy ?? null,
        model.routing?.pick ?? null,
        model.contextManagement?.[0]?.compactThreshold ?? 0.7,
        model.routes === 'preset' ? 'preset' : 'explicit'
      );
      if (Array.isArray(model.routes)) {
        for (const [rOrd, member] of model.routes.entries()) {
          const isLogical = isGatewayLogicalRouteMember(member);
          tx.run(
            `INSERT INTO config_gateway_route_members (
               scope_kind, owner_id, kind, instance_id, revision_id,
               owner_section, logical_model_id, ordinal, member_id, member_kind,
               provider_profile_id, provider_model, target_logical_model_id
             ) VALUES (?, ?, ?, ?, ?, 'chat', ?, ?, ?, ?, ?, ?, ?)`,
            key.scopeKind,
            key.ownerId,
            key.kind,
            key.instanceId,
            revisionId,
            model.id,
            rOrd,
            member.id,
            isLogical ? 'logical' : 'concrete',
            isLogical ? null : member.providerProfileId,
            isLogical ? null : member.providerModel,
            isLogical ? member.logicalModelId : null
          );
        }
      }
    }
    for (const [rOrd, member] of (doc.transcription?.routes ?? []).entries()) {
      tx.run(
        `INSERT INTO config_gateway_route_members (
           scope_kind, owner_id, kind, instance_id, revision_id,
           owner_section, logical_model_id, ordinal, member_id, member_kind,
           provider_profile_id, provider_model, target_logical_model_id
         ) VALUES (?, ?, ?, ?, ?, 'transcription', '', ?, ?, 'concrete', ?, ?, NULL)`,
        key.scopeKind,
        key.ownerId,
        key.kind,
        key.instanceId,
        revisionId,
        rOrd,
        member.id,
        member.providerProfileId,
        member.providerModel
      );
    }
    for (const [ordinal, shape] of (doc.providerAccessShapes ?? []).entries()) {
      tx.run(
        `INSERT INTO config_gateway_access_shapes (
           scope_kind, owner_id, kind, instance_id, revision_id, ordinal, shape_id, shape_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        key.scopeKind,
        key.ownerId,
        key.kind,
        key.instanceId,
        revisionId,
        ordinal,
        shape.id,
        canonicalJsonText(shape)
      );
    }
  },
  readBodyInTx(tx, key, revisionId) {
    const row = tx.get<Record<string, unknown>>(
      `SELECT * FROM config_gateway_bodies
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    if (!row) {
      throw new OperationError(
        'recovery_required',
        `Missing gateway body for revision ${revisionId}.`,
        503
      );
    }
    const modelRows = tx.all<Record<string, unknown>>(
      `SELECT * FROM config_gateway_logical_models
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
       ORDER BY ordinal ASC`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    const routeRows = tx.all<Record<string, unknown>>(
      `SELECT * FROM config_gateway_route_members
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
       ORDER BY owner_section ASC, logical_model_id ASC, ordinal ASC`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    const shapeRows = tx.all<{ shape_json: string }>(
      `SELECT shape_json FROM config_gateway_access_shapes
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
       ORDER BY ordinal ASC`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    const chatRoutesByModel = new Map<string, Array<Record<string, unknown>>>();
    const transcriptionRoutes: Array<Record<string, unknown>> = [];
    for (const r of routeRows) {
      const entry =
        r.member_kind === 'logical'
          ? { id: r.member_id, logicalModelId: r.target_logical_model_id }
          : {
              id: r.member_id,
              providerProfileId: r.provider_profile_id,
              providerModel: r.provider_model,
            };
      if (r.owner_section === 'transcription') {
        transcriptionRoutes.push(entry);
      } else {
        const lmId = String(r.logical_model_id);
        const list = chatRoutesByModel.get(lmId) ?? [];
        list.push(entry);
        chatRoutesByModel.set(lmId, list);
      }
    }
    const extensions = readRevisionExtensionsInTx(tx, key, revisionId);
    const rawDoc: Record<string, unknown> = {
      schemaVersion: 1,
      requiredFeatures: JSON.parse(String(row.required_features_json)),
      ...(extensions ? { extensions } : {}),
      enabled: row.enabled === 1,
      ...(row.default_logical_model_id !== null
        ? { defaultLogicalModelId: row.default_logical_model_id }
        : {}),
      ...(row.title_logical_model_id !== null
        ? { titleLogicalModelId: row.title_logical_model_id }
        : {}),
      logicalModels: modelRows.map((m) => {
        const routing: Record<string, unknown> = {};
        if (m.routing_strategy !== null) routing.strategy = m.routing_strategy;
        if (m.routing_pick !== null) routing.pick = m.routing_pick;
        return {
          id: m.logical_model_id,
          displayName: m.display_name,
          ...(Object.keys(routing).length > 0 ? { routing } : {}),
          contextManagement: [{ type: 'compaction', compactThreshold: m.compact_threshold }],
          routes:
            m.routes_mode === 'preset'
              ? 'preset'
              : (chatRoutesByModel.get(String(m.logical_model_id)) ?? []),
        };
      }),
      ...(shapeRows.length > 0
        ? { providerAccessShapes: shapeRows.map((s) => JSON.parse(s.shape_json)) }
        : {}),
      ...(transcriptionRoutes.length > 0
        ? {
            transcription: {
              ...(row.transcription_auto_failover !== null
                ? { routing: { autoFailover: row.transcription_auto_failover === 1 } }
                : {}),
              routes: transcriptionRoutes,
            },
          }
        : {}),
    };
    return GatewayConfigV1Schema.parse(rawDoc);
  },
};

// ---------------------------------------------------------------------------
// 3. model-presets descriptor (C, descriptive)
// ---------------------------------------------------------------------------

export const modelPresetsKindDescriptor: ConfigKindDescriptor<
  'model-presets',
  ModelPresetsConfigV1
> = {
  kind: 'model-presets',
  ownerModule: 'Gateway',
  ...CONFIG_KIND_METADATA['model-presets'],
  parseDocument(raw) {
    const parsed = ModelPresetsConfigV1Schema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'Invalid model-presets document.',
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'descriptive');
    return { document: parsed.data, warnings };
  },
  formatExportText: formatCanonicalConfigExport,
  computeDocumentDigest: (doc) => computeCanonicalDocumentDigest('model-presets', 1, doc),
  diff({ base, next }) {
    const changedPaths = diffTopLevelKeys(
      base as Record<string, unknown> | null,
      next as Record<string, unknown> | null
    );
    return {
      changedPaths,
      horizons: mapFieldHorizons(changedPaths, {}, 'turn-admission'),
      widening: false,
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, key, revisionId, doc) {
    for (const tier of ['pro', 'core', 'flash', 'lite'] as const) {
      for (const [ordinal, entry] of doc.tiers[tier].entries()) {
        tx.run(
          `INSERT INTO config_model_preset_entries (
             scope_kind, owner_id, kind, instance_id, revision_id, tier, ordinal, provider, model
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          key.scopeKind,
          key.ownerId,
          key.kind,
          key.instanceId,
          revisionId,
          tier,
          ordinal,
          entry.provider,
          entry.model
        );
      }
    }
  },
  readBodyInTx(tx, key, revisionId) {
    const rows = tx.all<{
      tier: 'pro' | 'core' | 'flash' | 'lite';
      provider: string;
      model: string;
    }>(
      `SELECT tier, provider, model FROM config_model_preset_entries
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
       ORDER BY tier ASC, ordinal ASC`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    const tiers: Record<
      'pro' | 'core' | 'flash' | 'lite',
      Array<{ provider: string; model: string }>
    > = {
      pro: [],
      core: [],
      flash: [],
      lite: [],
    };
    for (const r of rows) tiers[r.tier].push({ provider: r.provider, model: r.model });
    const extensions = readRevisionExtensionsInTx(tx, key, revisionId);
    return ModelPresetsConfigV1Schema.parse({
      schemaVersion: 1,
      tiers,
      ...(extensions ? { extensions } : {}),
    });
  },
};

// ---------------------------------------------------------------------------
// 4. model-catalog descriptor (C, descriptive)
// ---------------------------------------------------------------------------

export const modelCatalogKindDescriptor: ConfigKindDescriptor<
  'model-catalog',
  ModelCatalogConfigV1
> = {
  kind: 'model-catalog',
  ownerModule: 'Gateway',
  ...CONFIG_KIND_METADATA['model-catalog'],
  parseDocument(raw) {
    const parsed = ModelCatalogConfigV1Schema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        formatDescriptorZodError('model-catalog', parsed.error),
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'descriptive');
    return { document: parsed.data, warnings };
  },
  formatExportText: formatCanonicalConfigExport,
  computeDocumentDigest: (doc) => computeCanonicalDocumentDigest('model-catalog', 1, doc),
  diff({ base, next }) {
    const changedPaths = diffTopLevelKeys(
      base as Record<string, unknown> | null,
      next as Record<string, unknown> | null
    );
    return {
      changedPaths,
      horizons: mapFieldHorizons(changedPaths, {}, 'turn-admission'),
      widening: false,
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, key, revisionId, doc) {
    for (const [providerKey, providerEntry] of Object.entries(doc.providers)) {
      for (const [modelKey, metadata] of Object.entries(providerEntry.models)) {
        tx.run(
          `INSERT INTO config_model_catalog_entries (
             scope_kind, owner_id, kind, instance_id, revision_id,
             provider_key, model_key, family, context_limit, output_limit, metadata_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          key.scopeKind,
          key.ownerId,
          key.kind,
          key.instanceId,
          revisionId,
          providerKey,
          modelKey,
          metadata.family ?? null,
          metadata.limit?.context ?? null,
          metadata.limit?.output ?? null,
          canonicalJsonText(metadata)
        );
      }
    }
  },
  readBodyInTx(tx, key, revisionId) {
    const rows = tx.all<{ provider_key: string; model_key: string; metadata_json: string }>(
      `SELECT provider_key, model_key, metadata_json FROM config_model_catalog_entries
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
       ORDER BY provider_key ASC, model_key ASC`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    const providers: Record<string, { models: Record<string, unknown> }> = {};
    for (const r of rows) {
      providers[r.provider_key] ??= { models: {} };
      providers[r.provider_key]!.models[r.model_key] = JSON.parse(r.metadata_json);
    }
    const extensions = readRevisionExtensionsInTx(tx, key, revisionId);
    return ModelCatalogConfigV1Schema.parse({
      schemaVersion: 1,
      providers,
      ...(extensions ? { extensions } : {}),
    });
  },
};

// ---------------------------------------------------------------------------
// 5. provider/<id> descriptor (C, v2, removable, R1 #5)
// ---------------------------------------------------------------------------

export const providerKindDescriptor: ConfigKindDescriptor<'provider', ProviderConfigV2> = {
  kind: 'provider',
  ownerModule: 'Gateway',
  ...CONFIG_KIND_METADATA.provider,
  parseDocument(raw, key) {
    const parsed = ProviderConfigV2Schema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'Invalid provider document.',
        400
      );
    }
    if (parsed.data.id !== key.instanceId) {
      throw new OperationError(
        'invalid_request',
        `Provider document id "${parsed.data.id}" must match key instanceId "${key.instanceId}".`,
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'authority');
    const doc = { ...parsed.data };
    if (doc.modelMetadata && Object.keys(doc.modelMetadata).length === 0) {
      delete doc.modelMetadata;
    }
    return { document: doc, warnings };
  },
  formatExportText: formatCanonicalConfigExport,
  computeDocumentDigest: (doc) => computeCanonicalDocumentDigest('provider', 2, doc),
  diff({ base, next, remove, existingDependents }) {
    if (remove) {
      return {
        changedPaths: ['removed'],
        horizons: [{ fieldPath: 'removed', horizon: 'immediate' }],
        widening: false,
        nonLockoutOk: true,
        unavailableDependents: [...(existingDependents ?? [])],
        warnings: [],
      };
    }
    const changedPaths = diffTopLevelKeys(
      base as Record<string, unknown> | null,
      next as Record<string, unknown> | null
    );
    return {
      changedPaths,
      horizons: mapFieldHorizons(
        changedPaths,
        {
          credentialSource: 'immediate',
          baseUrl: 'immediate',
          models: 'turn-admission',
          modelMetadata: 'turn-admission',
          defaultModel: 'turn-admission',
        },
        'immediate'
      ),
      widening: changedPaths.includes('baseUrl') || changedPaths.includes('credentialSource'),
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, key, revisionId, doc) {
    const cs = doc.credentialSource;
    tx.run(
      `INSERT INTO config_provider_bodies (
         scope_kind, owner_id, kind, instance_id, revision_id,
         provider_id, provider_kind, category, vendor, display_name, base_url, default_model,
         credential_source_kind, secret_ref, subscription_provider_id, subscription_slot_id, local_backend_id,
         required_features_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId,
      doc.id,
      doc.kind,
      doc.category ?? null,
      doc.vendor ?? null,
      doc.displayName,
      doc.baseUrl ?? null,
      doc.defaultModel ?? null,
      cs.kind,
      cs.kind === 'vault-key' ? cs.secretRef : null,
      cs.kind === 'subscription' ? cs.subscriptionProviderId : null,
      cs.kind === 'subscription' ? cs.accountSlotId : null,
      cs.kind === 'local-backend' ? cs.backendId : null,
      doc.requiredFeatures ? canonicalJsonText(doc.requiredFeatures) : null
    );
    for (const [ordinal, modelId] of doc.models.entries()) {
      const meta = doc.modelMetadata?.[modelId];
      tx.run(
        `INSERT INTO config_provider_models (
           scope_kind, owner_id, kind, instance_id, revision_id, ordinal, model_id, metadata_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        key.scopeKind,
        key.ownerId,
        key.kind,
        key.instanceId,
        revisionId,
        ordinal,
        modelId,
        meta ? canonicalJsonText(meta) : null
      );
    }
  },
  readBodyInTx(tx, key, revisionId) {
    const row = tx.get<Record<string, unknown>>(
      `SELECT * FROM config_provider_bodies
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    if (!row) {
      throw new OperationError(
        'recovery_required',
        `Missing provider body for revision ${revisionId}.`,
        503
      );
    }
    const modelRows = tx.all<{ model_id: string; metadata_json: string | null }>(
      `SELECT model_id, metadata_json FROM config_provider_models
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
       ORDER BY ordinal ASC`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    const modelMetadata: Record<string, unknown> = {};
    for (const m of modelRows) {
      if (m.metadata_json) modelMetadata[m.model_id] = JSON.parse(m.metadata_json);
    }
    let credentialSource: Record<string, unknown>;
    if (row.credential_source_kind === 'vault-key') {
      credentialSource = { kind: 'vault-key', secretRef: row.secret_ref };
    } else if (row.credential_source_kind === 'subscription') {
      credentialSource = {
        kind: 'subscription',
        subscriptionProviderId: row.subscription_provider_id,
        accountSlotId: row.subscription_slot_id,
      };
    } else if (row.credential_source_kind === 'local-backend') {
      credentialSource = { kind: 'local-backend', backendId: row.local_backend_id };
    } else {
      credentialSource = { kind: 'none' };
    }
    const extensions = readRevisionExtensionsInTx(tx, key, revisionId);
    const parsed = ProviderConfigV2Schema.parse({
      schemaVersion: 2,
      ...(row.required_features_json
        ? { requiredFeatures: JSON.parse(String(row.required_features_json)) }
        : {}),
      ...(extensions ? { extensions } : {}),
      id: row.provider_id,
      kind: row.provider_kind,
      ...(row.category !== null ? { category: row.category } : {}),
      ...(row.vendor !== null ? { vendor: row.vendor } : {}),
      displayName: row.display_name,
      ...(row.base_url !== null ? { baseUrl: row.base_url } : {}),
      ...(row.default_model !== null ? { defaultModel: row.default_model } : {}),
      models: modelRows.map((m) => m.model_id),
      ...(Object.keys(modelMetadata).length > 0 ? { modelMetadata } : {}),
      credentialSource,
    });
    if (parsed.id !== key.instanceId) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Entry',
        check: 'provider-body-id-mismatch',
        stage: 'execute',
      });
    }
    return parsed;
  },
};

/**
 * Finds all Gateway logical model and transcription route members referencing `providerProfileId`
 * without altering, rewriting, or rebinding any Gateway route (S2 §4.7, R1 #5).
 */
export function findGatewayMembersReferencingProvider(
  gateway: GatewayConfigV1 | null,
  providerProfileId: string
): readonly string[] {
  if (!gateway) return [];
  const dependents: string[] = [];
  for (const model of gateway.logicalModels) {
    if (!Array.isArray(model.routes)) continue;
    for (const member of model.routes) {
      if (!isGatewayLogicalRouteMember(member) && member.providerProfileId === providerProfileId) {
        dependents.push(`gateway.logicalModels.${model.id}.routes.${member.id}`);
      }
    }
  }
  for (const member of gateway.transcription?.routes ?? []) {
    if (member.providerProfileId === providerProfileId) {
      dependents.push(`gateway.transcription.routes.${member.id}`);
    }
  }
  return dependents;
}

/** Vault hook executed inside the winning C transaction for exact Provider key removal (R1 #5). */
export interface ProviderRemovalVaultHooks {
  readonly revokeKeyReferenceInTx: (args: {
    readonly secretRef: string;
    readonly expectedMaterialVersion?: number | undefined;
  }) => {
    readonly status: 'revoked' | 'already-revoked-without-material' | 'absent';
    readonly needsExternalErasure: boolean;
  };
  readonly eraseExternalMaterialAfterCommit?: (
    secretRef: string
  ) => Promise<'confirmed' | 'failed' | 'unknown'>;
}

/**
 * Executes atomic Provider profile removal inside the winning C transaction (S2 §4.7, R1 #5).
 *
 * - Key profiles revoke only their exact Server `secretRef` (never an account pair) inside the same
 *   C transaction as the winning head change; a stale or losing removal withdraws nothing.
 * - Subscription profiles and credentialless profiles trigger ZERO account or key withdrawal.
 * - Gateway routes referencing the removed Provider stay authored and become unavailable.
 */
/**
 * Synchronous Core-transaction half of Provider profile removal (S2 §4.7, R1 #5).
 * Runs inside the SQLite write transaction so head tombstoning and exact `secretRef` revocation
 * commit atomically, returning `pendingExternalErasureRef` for post-commit external erasure.
 */
export function removeProviderProfileInCoreTx(args: {
  readonly tx: ConfigSqlHandle;
  readonly providerId: string;
  readonly expectedRevisionId: string;
  readonly expectedMaterialVersion?: number | undefined;
  readonly proposer: ActorRef;
  readonly reason: string;
  readonly decisionId: string;
  readonly auditEventId: string;
  readonly publishedAt: string;
  readonly targetGeneration: string;
  readonly requestKey: string;
  readonly vaultHooks: Pick<ProviderRemovalVaultHooks, 'revokeKeyReferenceInTx'>;
  readonly authorizer: ConfigPolicyAuthorizer;
}): {
  readonly revision: ConfigStoredRevision<ProviderConfigV2>;
  readonly replayed: boolean;
  readonly unavailableDependents: readonly string[];
  readonly pendingExternalErasureRef: string | null;
} {
  const key: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'provider',
    instanceId: args.providerId,
  };
  const auth = args.authorizer({
    actor: args.proposer,
    action: 'remove',
    key,
    widening: false,
  });
  if (!auth.allowed) {
    throw new OperationError(
      'forbidden',
      auth.reason ?? 'Provider removal is not authorized.',
      403
    );
  }

  const currentHead = readConfigHeadInTx(args.tx, providerKindDescriptor, key);
  if (!currentHead || currentHead.removed || !currentHead.document) {
    throw new OperationError(
      'config_revision_conflict',
      `Provider "${args.providerId}" is not active.`,
      409
    );
  }
  if (currentHead.revisionId !== args.expectedRevisionId) {
    throw new OperationError(
      'config_revision_conflict',
      `Stale Provider revision ${args.expectedRevisionId}; current head is ${currentHead.revisionId}.`,
      409
    );
  }

  const gatewayHead = readConfigHeadInTx(args.tx, gatewayKindDescriptor, {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  });
  const unavailableDependents = findGatewayMembersReferencingProvider(
    gatewayHead?.document ?? null,
    args.providerId
  );

  const inputHash = policyDigest([
    'openkit.provider.remove.v1',
    args.providerId,
    args.expectedRevisionId,
    args.reason,
  ]);
  const published = publishConfigRevisionInTx(args.tx, providerKindDescriptor, {
    key,
    expectedRevisionId: args.expectedRevisionId,
    document: null,
    remove: true,
    proposer: args.proposer,
    reason: args.reason,
    decisionId: args.decisionId,
    auditEventId: args.auditEventId,
    publishedAt: args.publishedAt,
    targetGeneration: args.targetGeneration,
    requestKey: args.requestKey,
    inputHash,
  });

  if (published.replayed) {
    return {
      revision: published.revision,
      replayed: true,
      unavailableDependents,
      pendingExternalErasureRef: null,
    };
  }

  const cs = currentHead.document.credentialSource;
  if (cs.kind !== 'vault-key') {
    // Subscription and credentialless profiles NEVER withdraw an account or unrelated Vault key.
    return {
      revision: published.revision,
      replayed: false,
      unavailableDependents,
      pendingExternalErasureRef: null,
    };
  }

  const revoked = args.vaultHooks.revokeKeyReferenceInTx({
    secretRef: cs.secretRef,
    expectedMaterialVersion: args.expectedMaterialVersion,
  });

  return {
    revision: published.revision,
    replayed: false,
    unavailableDependents,
    pendingExternalErasureRef: revoked.needsExternalErasure ? cs.secretRef : null,
  };
}

/**
 * Executes atomic Provider profile removal inside the winning C transaction (S2 §4.7, R1 #5).
 *
 * - Key profiles revoke only their exact Server `secretRef` (never an account pair) inside the same
 *   C transaction as the winning head change; a stale or losing removal withdraws nothing.
 * - Subscription profiles and credentialless profiles trigger ZERO account or key withdrawal.
 * - Gateway routes referencing the removed Provider stay authored and become unavailable.
 */
export async function removeProviderProfileAtomic(args: {
  readonly tx: ConfigSqlHandle;
  readonly providerId: string;
  readonly expectedRevisionId: string;
  readonly expectedMaterialVersion?: number | undefined;
  readonly proposer: ActorRef;
  readonly reason: string;
  readonly decisionId: string;
  readonly auditEventId: string;
  readonly publishedAt: string;
  readonly targetGeneration: string;
  readonly requestKey: string;
  readonly vaultHooks: ProviderRemovalVaultHooks;
  readonly authorizer: ConfigPolicyAuthorizer;
}): Promise<{
  readonly revision: ConfigStoredRevision<ProviderConfigV2>;
  readonly replayed: boolean;
  readonly unavailableDependents: readonly string[];
  readonly externalErasure?: {
    readonly status: 'confirmed' | 'failed' | 'unknown';
    readonly referenceId: string;
  };
}> {
  const txResult = removeProviderProfileInCoreTx(args);
  if (!txResult.pendingExternalErasureRef || !args.vaultHooks.eraseExternalMaterialAfterCommit) {
    return {
      revision: txResult.revision,
      replayed: txResult.replayed,
      unavailableDependents: txResult.unavailableDependents,
    };
  }

  let erasureStatus: 'confirmed' | 'failed' | 'unknown';
  try {
    erasureStatus = await args.vaultHooks.eraseExternalMaterialAfterCommit(
      txResult.pendingExternalErasureRef
    );
  } catch {
    erasureStatus = 'unknown';
  }
  return {
    revision: txResult.revision,
    replayed: txResult.replayed,
    unavailableDependents: txResult.unavailableDependents,
    externalErasure: {
      status: erasureStatus,
      referenceId: txResult.pendingExternalErasureRef,
    },
  };
}

// ---------------------------------------------------------------------------
// 6. subscription/<pair> descriptor (C, descriptive, removable)
// ---------------------------------------------------------------------------

export const subscriptionKindDescriptor: ConfigKindDescriptor<
  'subscription',
  SubscriptionAccountConfigV1
> = {
  kind: 'subscription',
  ownerModule: 'Gateway',
  ...CONFIG_KIND_METADATA.subscription,
  parseDocument(raw) {
    const parsed = SubscriptionAccountConfigV1Schema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'Invalid subscription document.',
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'descriptive');
    return { document: parsed.data, warnings };
  },
  formatExportText: formatCanonicalConfigExport,
  computeDocumentDigest: (doc) => computeCanonicalDocumentDigest('subscription', 1, doc),
  diff({ base, next }) {
    const changedPaths = diffTopLevelKeys(
      base as Record<string, unknown> | null,
      next as Record<string, unknown> | null
    );
    return {
      changedPaths,
      horizons: mapFieldHorizons(changedPaths, {}, 'immediate'),
      widening: false,
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, key, revisionId, doc) {
    tx.run(
      `INSERT INTO config_subscription_bodies (
         scope_kind, owner_id, kind, instance_id, revision_id,
         subscription_provider_id, account_slot_id, display_name,
         codex_auto_use_weekly_reset, codex_auto_use_expiring_reset, codex_use_credits,
         required_features_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId,
      doc.subscriptionProviderId,
      doc.accountSlotId,
      doc.displayName ?? null,
      doc.codexAutoUseWeeklyReset === undefined ? null : doc.codexAutoUseWeeklyReset ? 1 : 0,
      doc.codexAutoUseExpiringReset === undefined ? null : doc.codexAutoUseExpiringReset ? 1 : 0,
      doc.codexUseCredits === undefined ? null : doc.codexUseCredits ? 1 : 0,
      doc.requiredFeatures ? canonicalJsonText(doc.requiredFeatures) : null
    );
  },
  readBodyInTx(tx, key, revisionId) {
    const row = tx.get<Record<string, unknown>>(
      `SELECT * FROM config_subscription_bodies
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    if (!row) {
      throw new OperationError(
        'recovery_required',
        `Missing subscription body for revision ${revisionId}.`,
        503
      );
    }
    const extensions = readRevisionExtensionsInTx(tx, key, revisionId);
    return SubscriptionAccountConfigV1Schema.parse({
      schemaVersion: 1,
      ...(row.required_features_json
        ? { requiredFeatures: JSON.parse(String(row.required_features_json)) }
        : {}),
      ...(extensions ? { extensions } : {}),
      subscriptionProviderId: row.subscription_provider_id,
      accountSlotId: row.account_slot_id,
      ...(row.display_name !== null ? { displayName: row.display_name } : {}),
      ...(row.codex_auto_use_weekly_reset !== null
        ? { codexAutoUseWeeklyReset: row.codex_auto_use_weekly_reset === 1 }
        : {}),
      ...(row.codex_auto_use_expiring_reset !== null
        ? { codexAutoUseExpiringReset: row.codex_auto_use_expiring_reset === 1 }
        : {}),
      ...(row.codex_use_credits !== null ? { codexUseCredits: row.codex_use_credits === 1 } : {}),
    });
  },
};

// ---------------------------------------------------------------------------
// 7. local-ai/<backend> descriptor (C, authority, removable)
// ---------------------------------------------------------------------------

export const localAiKindDescriptor: ConfigKindDescriptor<'local-ai', LocalAiBackendConfigV1> = {
  kind: 'local-ai',
  ownerModule: 'Gateway',
  ...CONFIG_KIND_METADATA['local-ai'],
  parseDocument(raw, key) {
    const parsed = LocalAiBackendConfigV1Schema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'Invalid local-ai document.',
        400
      );
    }
    if (parsed.data.backendId !== key.instanceId) {
      throw new OperationError(
        'invalid_request',
        `local-ai backendId "${parsed.data.backendId}" must match key instanceId "${key.instanceId}".`,
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'authority');
    return { document: parsed.data, warnings };
  },
  formatExportText: formatCanonicalConfigExport,
  computeDocumentDigest: (doc) => computeCanonicalDocumentDigest('local-ai', 1, doc),
  diff({ base, next }) {
    const changedPaths = diffTopLevelKeys(
      base as Record<string, unknown> | null,
      next as Record<string, unknown> | null
    );
    return {
      changedPaths,
      horizons: mapFieldHorizons(changedPaths, {}, 'immediate'),
      widening: next?.enabled === true && base?.enabled !== true,
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, key, revisionId, doc) {
    tx.run(
      `INSERT INTO config_local_ai_bodies (
         scope_kind, owner_id, kind, instance_id, revision_id,
         backend_id, enabled, selected_model_id, threads,
         license_accepted_at, license_accepted_by_user_id, license_model_id, license_terms_digest,
         required_features_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId,
      doc.backendId,
      doc.enabled ? 1 : 0,
      doc.selectedModelId,
      doc.threads,
      doc.licenseAcceptance.acceptedAt,
      doc.licenseAcceptance.acceptedByUserId ?? null,
      doc.licenseAcceptance.modelId,
      doc.licenseAcceptance.termsDigest ?? null,
      doc.requiredFeatures ? canonicalJsonText(doc.requiredFeatures) : null
    );
  },
  readBodyInTx(tx, key, revisionId) {
    const row = tx.get<Record<string, unknown>>(
      `SELECT * FROM config_local_ai_bodies
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    if (!row) {
      throw new OperationError(
        'recovery_required',
        `Missing local-ai body for revision ${revisionId}.`,
        503
      );
    }
    const extensions = readRevisionExtensionsInTx(tx, key, revisionId);
    return LocalAiBackendConfigV1Schema.parse({
      schemaVersion: 1,
      ...(row.required_features_json
        ? { requiredFeatures: JSON.parse(String(row.required_features_json)) }
        : {}),
      ...(extensions ? { extensions } : {}),
      backendId: row.backend_id,
      enabled: row.enabled === 1,
      selectedModelId: row.selected_model_id,
      threads: row.threads,
      licenseAcceptance: {
        acceptedAt: row.license_accepted_at,
        ...(row.license_accepted_by_user_id !== null
          ? { acceptedByUserId: row.license_accepted_by_user_id }
          : {}),
        modelId: row.license_model_id,
        ...(row.license_terms_digest !== null ? { termsDigest: row.license_terms_digest } : {}),
      },
    });
  },
};

// ---------------------------------------------------------------------------
// 8. agent/<id> descriptor (C, v2, authority, removable, R1 #6)
// ---------------------------------------------------------------------------

export const agentKindDescriptor: ConfigKindDescriptor<'agent', AgentConfigV2> = {
  kind: 'agent',
  ownerModule: 'Execution',
  ...CONFIG_KIND_METADATA.agent,
  parseDocument(raw, key) {
    const parsed = AgentConfigV2Schema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'Invalid agent document.',
        400
      );
    }
    if (parsed.data.id !== key.instanceId) {
      throw new OperationError(
        'invalid_request',
        `Agent id "${parsed.data.id}" must match key instanceId "${key.instanceId}".`,
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'authority');
    const doc = { ...parsed.data };
    if (doc.profiles && doc.profiles.length === 0) delete doc.profiles;
    if (doc.skills && doc.skills.length === 0) delete doc.skills;
    if (doc.mcp && doc.mcp.length === 0) delete doc.mcp;
    return { document: doc, warnings };
  },
  formatExportText: formatCanonicalConfigExport,
  computeDocumentDigest: (doc) => computeCanonicalDocumentDigest('agent', 2, doc),
  diff({ base, next }) {
    const changedPaths = diffTopLevelKeys(
      base as Record<string, unknown> | null,
      next as Record<string, unknown> | null
    );
    const horizons = mapFieldHorizons(
      changedPaths,
      {
        runtime: 'sandbox-quiescence',
        sandbox: 'sandbox-quiescence',
        workspace: 'sandbox-quiescence',
        models: 'turn-admission',
        profiles: 'turn-admission',
        skills: 'turn-admission',
        mcp: 'turn-admission',
        connectors: 'turn-admission',
      },
      'turn-admission'
    );
    const widening =
      changedPaths.includes('sandbox') ||
      changedPaths.includes('runtime') ||
      changedPaths.includes('mcp') ||
      changedPaths.includes('connectors');
    return {
      changedPaths,
      horizons,
      widening,
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, key, revisionId, doc) {
    tx.run(
      `INSERT INTO config_agent_bodies (
         scope_kind, owner_id, kind, instance_id, revision_id,
         agent_id, display_name, default_profile_id,
         preferred_logical_model_id, reasoning_effort, allowed_models_all,
         runtime_adapter, runtime_kind, runtime_version,
         runtime_image_kind, runtime_image_ref, runtime_image_pull_policy,
         runtime_image_build_json, runtime_environment_json,
         sandbox_json, workspace_json, required_features_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId,
      doc.id,
      doc.displayName,
      doc.defaultProfileId ?? null,
      doc.models.preferredLogicalModelId,
      doc.models.reasoningEffort ?? null,
      doc.models.allowedLogicalModelIds === 'all' ? 1 : 0,
      doc.runtime.adapter,
      doc.runtime.kind,
      doc.runtime.version ?? null,
      doc.runtime.image.kind,
      doc.runtime.image.kind === 'reference' ? doc.runtime.image.ref : null,
      doc.runtime.image.kind === 'reference' ? doc.runtime.image.pullPolicy : null,
      doc.runtime.image.kind === 'build' ? canonicalJsonText(doc.runtime.image) : null,
      doc.runtime.environment ? canonicalJsonText(doc.runtime.environment) : null,
      doc.sandbox ? canonicalJsonText(doc.sandbox) : null,
      doc.workspace ? canonicalJsonText(doc.workspace) : null,
      doc.requiredFeatures ? canonicalJsonText(doc.requiredFeatures) : null
    );
    const insertItem = (itemKind: string, ordinal: number, itemId: string, detail: unknown) => {
      tx.run(
        `INSERT INTO config_agent_items (
           scope_kind, owner_id, kind, instance_id, revision_id, item_kind, ordinal, item_id, detail_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        key.scopeKind,
        key.ownerId,
        key.kind,
        key.instanceId,
        revisionId,
        itemKind,
        ordinal,
        itemId,
        detail === null ? null : canonicalJsonText(detail)
      );
    };
    for (const [ord, bin] of doc.runtime.binaries.entries()) insertItem('binary', ord, bin.id, bin);
    if (Array.isArray(doc.models.allowedLogicalModelIds)) {
      for (const [ord, mId] of doc.models.allowedLogicalModelIds.entries())
        insertItem('allowed-model', ord, mId, null);
    }
    for (const [ord, profile] of (doc.profiles ?? []).entries())
      insertItem('profile', ord, profile.id, profile);
    for (const [ord, skill] of (doc.skills ?? []).entries())
      insertItem('skill', ord, skill.id, skill);
    for (const [ord, mcp] of (doc.mcp ?? []).entries()) insertItem('mcp', ord, mcp.id, mcp);
    for (const [ord, connectorId] of (doc.connectors ?? []).entries())
      insertItem('connector', ord, connectorId, null);
  },
  readBodyInTx(tx, key, revisionId) {
    const row = tx.get<Record<string, unknown>>(
      `SELECT * FROM config_agent_bodies
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    if (!row) {
      throw new OperationError(
        'recovery_required',
        `Missing agent body for revision ${revisionId}.`,
        503
      );
    }
    const items = tx.all<{ item_kind: string; item_id: string; detail_json: string | null }>(
      `SELECT item_kind, item_id, detail_json FROM config_agent_items
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
       ORDER BY item_kind ASC, ordinal ASC`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    const binaries: unknown[] = [];
    const allowedModels: string[] = [];
    const profiles: unknown[] = [];
    const skills: unknown[] = [];
    const mcp: unknown[] = [];
    const connectors: string[] = [];
    for (const item of items) {
      if (item.item_kind === 'binary' && item.detail_json)
        binaries.push(JSON.parse(item.detail_json));
      else if (item.item_kind === 'allowed-model') allowedModels.push(item.item_id);
      else if (item.item_kind === 'profile' && item.detail_json)
        profiles.push(JSON.parse(item.detail_json));
      else if (item.item_kind === 'skill' && item.detail_json)
        skills.push(JSON.parse(item.detail_json));
      else if (item.item_kind === 'mcp' && item.detail_json) mcp.push(JSON.parse(item.detail_json));
      else if (item.item_kind === 'connector') connectors.push(item.item_id);
    }
    const extensions = readRevisionExtensionsInTx(tx, key, revisionId);
    const requiredFeatures = row.required_features_json
      ? (JSON.parse(String(row.required_features_json)) as string[])
      : undefined;
    const hasConnectorFeature =
      Array.isArray(requiredFeatures) && requiredFeatures.includes(AGENT_CONNECTORS_FEATURE);
    if (!hasConnectorFeature && connectors.length > 0) {
      throw new OperationError(
        'recovery_required',
        `Stored Agent ${key.instanceId} revision ${revisionId} holds connector items without required feature ${AGENT_CONNECTORS_FEATURE}.`,
        503
      );
    }
    const image =
      row.runtime_image_kind === 'build'
        ? JSON.parse(String(row.runtime_image_build_json))
        : {
            kind: 'reference',
            ref: row.runtime_image_ref,
            pullPolicy: row.runtime_image_pull_policy,
          };
    return AgentConfigV2Schema.parse({
      schemaVersion: 2,
      ...(requiredFeatures ? { requiredFeatures } : {}),
      ...(extensions ? { extensions } : {}),
      id: row.agent_id,
      displayName: row.display_name,
      ...(row.default_profile_id !== null ? { defaultProfileId: row.default_profile_id } : {}),
      models: {
        preferredLogicalModelId: row.preferred_logical_model_id,
        ...(row.reasoning_effort !== null ? { reasoningEffort: row.reasoning_effort } : {}),
        allowedLogicalModelIds: row.allowed_models_all === 1 ? 'all' : allowedModels,
      },
      ...(profiles.length > 0 ? { profiles } : {}),
      runtime: {
        adapter: row.runtime_adapter,
        kind: row.runtime_kind,
        ...(row.runtime_version !== null ? { version: row.runtime_version } : {}),
        ...(row.runtime_environment_json
          ? { environment: JSON.parse(String(row.runtime_environment_json)) }
          : {}),
        binaries,
        image,
      },
      ...(row.sandbox_json ? { sandbox: JSON.parse(String(row.sandbox_json)) } : {}),
      ...(skills.length > 0 ? { skills } : {}),
      ...(mcp.length > 0 ? { mcp } : {}),
      ...(hasConnectorFeature ? { connectors } : {}),
      ...(row.workspace_json ? { workspace: JSON.parse(String(row.workspace_json)) } : {}),
    });
  },
};

// ---------------------------------------------------------------------------
// 9. internal-roles descriptor (C, descriptive)
// ---------------------------------------------------------------------------

export const internalRolesKindDescriptor: ConfigKindDescriptor<
  'internal-roles',
  InternalRolesConfigV1
> = {
  kind: 'internal-roles',
  ownerModule: 'Execution',
  ...CONFIG_KIND_METADATA['internal-roles'],
  parseDocument(raw) {
    const parsed = InternalRolesConfigV1WriteSchema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'Invalid internal-roles document.',
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'descriptive');
    return { document: parsed.data, warnings };
  },
  formatExportText: formatCanonicalConfigExport,
  computeDocumentDigest: (doc) => computeCanonicalDocumentDigest('internal-roles', 1, doc),
  diff({ base, next }) {
    const changedPaths = diffTopLevelKeys(
      base as Record<string, unknown> | null,
      next as Record<string, unknown> | null
    );
    return {
      changedPaths,
      horizons: mapFieldHorizons(changedPaths, {}, 'turn-admission'),
      widening: false,
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, key, revisionId, doc) {
    tx.run(
      `INSERT INTO config_internal_roles_bodies (
         scope_kind, owner_id, kind, instance_id, revision_id,
         default_logical_model_id, required_features_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId,
      doc.defaultLogicalModelId ?? null,
      doc.requiredFeatures ? canonicalJsonText(doc.requiredFeatures) : null
    );
    for (const [ordinal, p] of doc.profiles.entries()) {
      tx.run(
        `INSERT INTO config_internal_role_profiles (
           scope_kind, owner_id, kind, instance_id, revision_id,
           ordinal, profile_id, role_id, preferred_logical_model_id, reasoning_effort,
           max_model_turns, max_tool_calls, deadline_ms,
           compatible_models_json, required_capabilities_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        key.scopeKind,
        key.ownerId,
        key.kind,
        key.instanceId,
        revisionId,
        ordinal,
        p.id,
        p.roleId,
        p.preferredLogicalModelId ?? null,
        p.reasoningEffort ?? null,
        p.limits.maxModelTurns,
        p.limits.maxToolCalls,
        p.limits.deadlineMs,
        canonicalJsonText(p.compatibleLogicalModelIds),
        canonicalJsonText(p.requiredLogicalModelCapabilities)
      );
    }
  },
  readBodyInTx(tx, key, revisionId) {
    const row = tx.get<Record<string, unknown>>(
      `SELECT * FROM config_internal_roles_bodies
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    if (!row) {
      throw new OperationError(
        'recovery_required',
        `Missing internal-roles body for revision ${revisionId}.`,
        503
      );
    }
    const profiles = tx.all<Record<string, unknown>>(
      `SELECT * FROM config_internal_role_profiles
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
       ORDER BY ordinal ASC`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    const extensions = readRevisionExtensionsInTx(tx, key, revisionId);
    return InternalRolesConfigV1WriteSchema.parse({
      schemaVersion: 1,
      ...(row.required_features_json
        ? { requiredFeatures: JSON.parse(String(row.required_features_json)) }
        : {}),
      ...(extensions ? { extensions } : {}),
      ...(row.default_logical_model_id !== null
        ? { defaultLogicalModelId: row.default_logical_model_id }
        : {}),
      profiles: profiles.map((p) => ({
        id: p.profile_id,
        roleId: p.role_id,
        ...(p.preferred_logical_model_id !== null
          ? { preferredLogicalModelId: p.preferred_logical_model_id }
          : {}),
        ...(p.reasoning_effort !== null ? { reasoningEffort: p.reasoning_effort } : {}),
        compatibleLogicalModelIds: JSON.parse(String(p.compatible_models_json)),
        requiredLogicalModelCapabilities: JSON.parse(String(p.required_capabilities_json)),
        limits: {
          maxModelTurns: p.max_model_turns,
          maxToolCalls: p.max_tool_calls,
          deadlineMs: p.deadline_ms,
        },
      })),
    });
  },
};

// ---------------------------------------------------------------------------
// 10. workspace.settings descriptor (W, v2, authority, Channel refusal R1 #1)
// ---------------------------------------------------------------------------

export const workspaceSettingsKindDescriptor: ConfigKindDescriptor<
  'workspace.settings',
  WorkspaceSettingsConfigV2
> = {
  kind: 'workspace.settings',
  ownerModule: 'Workspace',
  ...CONFIG_KIND_METADATA['workspace.settings'],
  parseDocument(raw) {
    const parsed = WorkspaceSettingsConfigV2Schema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'Invalid workspace.settings document.',
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'authority');
    const doc = { ...parsed.data };
    if (doc.assistant?.resources && doc.assistant.resources.skillIds.length === 0) {
      const assistant = { ...doc.assistant };
      delete assistant.resources;
      doc.assistant = assistant;
    }
    return { document: doc, warnings };
  },
  formatExportText: formatCanonicalConfigExport,
  computeDocumentDigest: (doc) => computeCanonicalDocumentDigest('workspace.settings', 2, doc),
  diff({ base, next }) {
    const changedPaths = diffTopLevelKeys(
      base as Record<string, unknown> | null,
      next as Record<string, unknown> | null
    );
    const removesChannelRefusal = base?.channels === 'off' && next?.channels !== 'off';
    const horizons = mapFieldHorizons(
      changedPaths,
      {
        channels: 'immediate',
        agents: 'turn-admission',
        internalRoles: 'turn-admission',
        defaultAgentId: 'turn-admission',
        workDataCapture: 'turn-admission',
        roots: 'sandbox-quiescence',
        assistant: 'turn-admission',
        knowledgeMounts: 'turn-admission',
        knowledgeMaintenance: 'immediate',
      },
      'turn-admission'
    );
    return {
      changedPaths,
      horizons,
      widening:
        removesChannelRefusal || changedPaths.includes('roots') || changedPaths.includes('agents'),
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, key, revisionId, doc) {
    tx.run(
      `INSERT INTO config_workspace_settings_bodies (
         scope_kind, owner_id, kind, instance_id, revision_id,
         channels, has_default_agent_id, default_agent_id,
         work_capture_value, work_capture_tasks_json,
         knowledge_maintenance_json, assistant_repo_inspection_enabled, required_features_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId,
      doc.channels ?? null,
      doc.defaultAgentId !== undefined ? 1 : 0,
      doc.defaultAgentId ?? null,
      doc.workDataCapture?.value ?? null,
      doc.workDataCapture?.tasks ? canonicalJsonText(doc.workDataCapture.tasks) : null,
      doc.knowledgeMaintenance ? canonicalJsonText(doc.knowledgeMaintenance) : null,
      (doc.assistant?.repositoryInspection?.enabled ?? true) ? 1 : 0,
      doc.requiredFeatures ? canonicalJsonText(doc.requiredFeatures) : null
    );
    const insertItem = (itemKind: string, ordinal: number, itemId: string, detail: unknown) => {
      tx.run(
        `INSERT INTO config_workspace_settings_items (
           scope_kind, owner_id, kind, instance_id, revision_id, item_kind, ordinal, item_id, detail_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        key.scopeKind,
        key.ownerId,
        key.kind,
        key.instanceId,
        revisionId,
        itemKind,
        ordinal,
        itemId,
        detail === null ? null : canonicalJsonText(detail)
      );
    };
    for (const [ord, agent] of doc.agents.entries()) insertItem('agent', ord, agent.agentId, agent);
    for (const [ord, role] of doc.internalRoles.entries())
      insertItem('internal-role', ord, role.roleId, role);
    for (const [ord, root] of doc.roots.entries()) insertItem('root', ord, root.id, root);
    for (const [ord, skillId] of (doc.assistant?.resources?.skillIds ?? []).entries()) {
      insertItem('assistant-skill', ord, skillId, null);
    }
    for (const [ord, excluded] of (
      doc.assistant?.repositoryInspection?.excludedPaths ?? []
    ).entries()) {
      insertItem('repo-exclude', ord, excluded, null);
    }
    writeKnowledgeMountsInTx(tx, key, revisionId, doc.knowledgeMounts);
  },
  readBodyInTx(tx, key, revisionId) {
    const row = tx.get<Record<string, unknown>>(
      `SELECT * FROM config_workspace_settings_bodies
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    if (!row) {
      throw new OperationError(
        'recovery_required',
        `Missing workspace.settings body for revision ${revisionId}.`,
        503
      );
    }
    const items = tx.all<{ item_kind: string; item_id: string; detail_json: string | null }>(
      `SELECT item_kind, item_id, detail_json FROM config_workspace_settings_items
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
       ORDER BY item_kind ASC, ordinal ASC`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    const agents: unknown[] = [];
    const internalRoles: unknown[] = [];
    const roots: unknown[] = [];
    const skillIds: string[] = [];
    const excludedPaths: string[] = [];
    for (const item of items) {
      if (item.item_kind === 'agent' && item.detail_json) agents.push(JSON.parse(item.detail_json));
      else if (item.item_kind === 'internal-role' && item.detail_json)
        internalRoles.push(JSON.parse(item.detail_json));
      else if (item.item_kind === 'root' && item.detail_json)
        roots.push(JSON.parse(item.detail_json));
      else if (item.item_kind === 'assistant-skill') skillIds.push(item.item_id);
      else if (item.item_kind === 'repo-exclude') excludedPaths.push(item.item_id);
    }
    const mounts = readKnowledgeMountsInTx(tx, key, revisionId);
    const extensions = readRevisionExtensionsInTx(tx, key, revisionId);
    const workDataCapture: Record<string, unknown> = {};
    if (row.work_capture_value !== null) workDataCapture.value = row.work_capture_value;
    if (row.work_capture_tasks_json !== null)
      workDataCapture.tasks = JSON.parse(String(row.work_capture_tasks_json));
    return WorkspaceSettingsConfigV2Schema.parse({
      schemaVersion: 2,
      ...(row.required_features_json
        ? { requiredFeatures: JSON.parse(String(row.required_features_json)) }
        : {}),
      ...(extensions ? { extensions } : {}),
      ...(row.channels === 'off' ? { channels: 'off' } : {}),
      ...(row.has_default_agent_id === 1 ? { defaultAgentId: row.default_agent_id } : {}),
      ...(Object.keys(workDataCapture).length > 0 ? { workDataCapture } : {}),
      ...(mounts ? { knowledgeMounts: mounts } : {}),
      ...(row.knowledge_maintenance_json
        ? { knowledgeMaintenance: JSON.parse(String(row.knowledge_maintenance_json)) }
        : {}),
      agents,
      internalRoles,
      assistant: {
        ...(skillIds.length > 0 ? { resources: { skillIds } } : {}),
        repositoryInspection: {
          enabled: row.assistant_repo_inspection_enabled === 1,
          excludedPaths,
        },
      },
      roots,
    });
  },
};

// ---------------------------------------------------------------------------
// 11. workspace.data-sources descriptor (W, v2, authority, R1 #6)
// ---------------------------------------------------------------------------

export const workspaceDataSourcesKindDescriptor: ConfigKindDescriptor<
  'workspace.data-sources',
  WorkspaceDataSourcesConfigV2
> = {
  kind: 'workspace.data-sources',
  ownerModule: 'Workspace',
  ...CONFIG_KIND_METADATA['workspace.data-sources'],
  parseDocument(raw) {
    const parsed = WorkspaceDataSourcesConfigV2Schema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'Invalid workspace.data-sources document.',
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'authority');
    return { document: parsed.data, warnings };
  },
  formatExportText: formatCanonicalConfigExport,
  computeDocumentDigest: (doc) => computeCanonicalDocumentDigest('workspace.data-sources', 2, doc),
  diff({ base, next }) {
    const changedPaths = diffTopLevelKeys(
      base as Record<string, unknown> | null,
      next as Record<string, unknown> | null
    );
    return {
      changedPaths,
      horizons: mapFieldHorizons(changedPaths, {}, 'turn-admission'),
      widening: changedPaths.includes('sources'),
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, key, revisionId, doc) {
    for (const [ordinal, source] of doc.sources.entries()) {
      tx.run(
        `INSERT INTO config_workspace_data_sources (
           scope_kind, owner_id, kind, instance_id, revision_id,
           ordinal, source_id, source_kind, display_name, access, sensitivity,
           vault_grant_ref, status, locator_json, allowed_slot_kinds_json,
           repo_role, repo_default_branch, repo_worktree_mode,
           sync_options_json, required_features_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        key.scopeKind,
        key.ownerId,
        key.kind,
        key.instanceId,
        revisionId,
        ordinal,
        source.id,
        source.kind,
        source.displayName,
        source.access,
        source.sensitivity,
        source.vaultGrantRef ?? null,
        source.status,
        canonicalJsonText(source.locator),
        canonicalJsonText(source.allowedSlotKinds),
        source.repository?.role ?? null,
        source.repository?.defaultBranch ?? null,
        source.repository?.worktreeMode ?? null,
        source.syncOptions ? canonicalJsonText(source.syncOptions) : null,
        canonicalJsonText(source.requiredFeatures ?? [])
      );
    }
  },
  readBodyInTx(tx, key, revisionId) {
    const rows = tx.all<Record<string, unknown>>(
      `SELECT * FROM config_workspace_data_sources
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
       ORDER BY ordinal ASC`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    const extensions = readRevisionExtensionsInTx(tx, key, revisionId);
    return WorkspaceDataSourcesConfigV2Schema.parse({
      schemaVersion: 2,
      ...(extensions ? { extensions } : {}),
      sources: rows.map((r) => ({
        id: r.source_id,
        kind: r.source_kind,
        displayName: r.display_name,
        locator: JSON.parse(String(r.locator_json)),
        access: r.access,
        sensitivity: r.sensitivity,
        ...(r.vault_grant_ref !== null ? { vaultGrantRef: r.vault_grant_ref } : {}),
        allowedSlotKinds: JSON.parse(String(r.allowed_slot_kinds_json)),
        status: r.status,
        ...(r.repo_role !== null
          ? {
              repository: {
                role: r.repo_role,
                ...(r.repo_default_branch !== null ? { defaultBranch: r.repo_default_branch } : {}),
                worktreeMode: r.repo_worktree_mode ?? 'public-readonly',
              },
            }
          : {}),
        ...(r.sync_options_json ? { syncOptions: JSON.parse(String(r.sync_options_json)) } : {}),
        requiredFeatures: JSON.parse(String(r.required_features_json)),
      })),
    });
  },
};

// ---------------------------------------------------------------------------
// 12. user.preferences descriptor (U, descriptive)
// ---------------------------------------------------------------------------

export const userPreferencesKindDescriptor: ConfigKindDescriptor<
  'user.preferences',
  UserPreferencesConfigV1
> = {
  kind: 'user.preferences',
  ownerModule: 'Identity',
  ...CONFIG_KIND_METADATA['user.preferences'],
  parseDocument(raw) {
    const parsed = UserPreferencesConfigV1Schema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'Invalid user.preferences document.',
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'descriptive');
    return { document: parsed.data, warnings };
  },
  formatExportText: formatCanonicalConfigExport,
  computeDocumentDigest: (doc) => computeCanonicalDocumentDigest('user.preferences', 1, doc),
  diff({ base, next }) {
    const changedPaths = diffTopLevelKeys(
      base as Record<string, unknown> | null,
      next as Record<string, unknown> | null
    );
    return {
      changedPaths,
      horizons: mapFieldHorizons(changedPaths, {}, 'turn-admission'),
      widening: false,
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, key, revisionId, doc) {
    tx.run(
      `INSERT INTO config_user_preferences_bodies (
         scope_kind, owner_id, kind, instance_id, revision_id,
         knowledge_maintenance_json, required_features_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId,
      doc.knowledgeMaintenance ? canonicalJsonText(doc.knowledgeMaintenance) : null,
      doc.requiredFeatures ? canonicalJsonText(doc.requiredFeatures) : null
    );
    for (const [ordinal, ws] of doc.workspaces.entries()) {
      tx.run(
        `INSERT INTO config_user_workspace_preferences (
           scope_kind, owner_id, kind, instance_id, revision_id,
           ordinal, workspace_id, agent_id, profile_id, logical_model_id, internal_roles_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        key.scopeKind,
        key.ownerId,
        key.kind,
        key.instanceId,
        revisionId,
        ordinal,
        ws.workspaceId,
        ws.agentId ?? null,
        ws.profileId ?? null,
        ws.logicalModelId ?? null,
        canonicalJsonText(ws.internalRoles)
      );
    }
    writeKnowledgeMountsInTx(tx, key, revisionId, doc.knowledgeMounts);
  },
  readBodyInTx(tx, key, revisionId) {
    const row = tx.get<Record<string, unknown>>(
      `SELECT * FROM config_user_preferences_bodies
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    if (!row) {
      throw new OperationError(
        'recovery_required',
        `Missing user.preferences body for revision ${revisionId}.`,
        503
      );
    }
    const wsRows = tx.all<Record<string, unknown>>(
      `SELECT * FROM config_user_workspace_preferences
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?
       ORDER BY ordinal ASC`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
    const mounts = readKnowledgeMountsInTx(tx, key, revisionId);
    const extensions = readRevisionExtensionsInTx(tx, key, revisionId);
    return UserPreferencesConfigV1Schema.parse({
      schemaVersion: 1,
      ...(row.required_features_json
        ? { requiredFeatures: JSON.parse(String(row.required_features_json)) }
        : {}),
      ...(extensions ? { extensions } : {}),
      ...(mounts ? { knowledgeMounts: mounts } : {}),
      ...(row.knowledge_maintenance_json
        ? { knowledgeMaintenance: JSON.parse(String(row.knowledge_maintenance_json)) }
        : {}),
      workspaces: wsRows.map((w) => ({
        workspaceId: w.workspace_id,
        ...(w.agent_id !== null ? { agentId: w.agent_id } : {}),
        ...(w.profile_id !== null ? { profileId: w.profile_id } : {}),
        ...(w.logical_model_id !== null ? { logicalModelId: w.logical_model_id } : {}),
        internalRoles: JSON.parse(String(w.internal_roles_json)),
      })),
    });
  },
};

/** Type-erased descriptor for registry lookups and generic bundle orchestration. */
export type AnyConfigKindDescriptor = ConfigKindDescriptor<ConfigKindId, unknown>;

function eraseDescriptor<K extends ConfigKindId, TDoc>(
  descriptor: ConfigKindDescriptor<K, TDoc>
): AnyConfigKindDescriptor {
  return descriptor as unknown as AnyConfigKindDescriptor;
}

/** Registry mapping every non-Policy/non-Supply S2 kind to its descriptor. */
export const STANDARD_CONFIG_KIND_DESCRIPTORS: ReadonlyMap<ConfigKindId, AnyConfigKindDescriptor> =
  new Map<ConfigKindId, AnyConfigKindDescriptor>([
    ['server.runtime', eraseDescriptor(serverRuntimeKindDescriptor)],
    ['gateway', eraseDescriptor(gatewayKindDescriptor)],
    ['model-presets', eraseDescriptor(modelPresetsKindDescriptor)],
    ['model-catalog', eraseDescriptor(modelCatalogKindDescriptor)],
    ['provider', eraseDescriptor(providerKindDescriptor)],
    ['subscription', eraseDescriptor(subscriptionKindDescriptor)],
    ['local-ai', eraseDescriptor(localAiKindDescriptor)],
    ['agent', eraseDescriptor(agentKindDescriptor)],
    ['internal-roles', eraseDescriptor(internalRolesKindDescriptor)],
    ['workspace.settings', eraseDescriptor(workspaceSettingsKindDescriptor)],
    ['workspace.data-sources', eraseDescriptor(workspaceDataSourcesKindDescriptor)],
    ['user.preferences', eraseDescriptor(userPreferencesKindDescriptor)],
  ]);

/**
 * Uniform text round-trip validate + diff + pre-change Policy Kernel authorize + atomic apply
 * for any registered descriptor (S2 §4.8).
 */
export function applyTextConfigChangeInTx<TDoc>(args: {
  readonly tx: ConfigSqlHandle;
  readonly descriptor: ConfigKindDescriptor<ConfigKindId, TDoc>;
  readonly key: ConfigEntityKey;
  readonly expectedRevisionId: string | null;
  readonly text: string | null;
  readonly remove?: boolean | undefined;
  readonly proposer: ActorRef;
  readonly reason: string;
  readonly decisionId: string;
  readonly auditEventId: string;
  readonly publishedAt: string;
  readonly targetGeneration: string;
  readonly requestKey: string;
  readonly rollbackSourceRevisionId?: string | null | undefined;
  readonly authorizer: ConfigPolicyAuthorizer;
  readonly existingDependents?: readonly string[] | undefined;
}): {
  readonly revision: ConfigStoredRevision<TDoc>;
  readonly diff: ConfigSemanticDiff;
  readonly warnings: readonly ConfigExtensionWarning[];
  readonly replayed: boolean;
} {
  const remove = Boolean(args.remove);
  let parsedDoc: TDoc | null = null;
  let warnings: readonly ConfigExtensionWarning[] = [];
  if (!remove) {
    if (args.text === null) {
      throw new OperationError(
        'invalid_request',
        'Configuration text is required when remove is false.',
        400
      );
    }
    const rawObj = parseStrictConfigJsonc(
      args.text,
      undefined,
      `${args.key.kind}/${args.key.instanceId}`
    );
    const parsed = args.descriptor.parseDocument(rawObj, args.key);
    parsedDoc = parsed.document;
    warnings = parsed.warnings;
  }

  const currentHead = readConfigHeadInTx(args.tx, args.descriptor, args.key);
  const diff = args.descriptor.diff({
    key: args.key,
    base: currentHead?.document ?? null,
    next: parsedDoc,
    remove,
    existingDependents: args.existingDependents,
  });

  if (!diff.nonLockoutOk) {
    throw new OperationError(
      'policy_no_administrator_left',
      'Configuration change refused: would lock out all deployment administrators.',
      409
    );
  }

  const action = remove
    ? 'remove'
    : args.rollbackSourceRevisionId
      ? 'rollback'
      : currentHead === null
        ? 'create'
        : 'replace';

  const removesChannelRefusal =
    args.key.kind === 'workspace.settings' &&
    (currentHead?.document as WorkspaceSettingsConfigV2 | null)?.channels === 'off' &&
    (parsedDoc as WorkspaceSettingsConfigV2 | null)?.channels !== 'off';

  // Always check PRE-CHANGE Policy authority (ENG-NO-CEILING-FILE-1228).
  const authResult = args.authorizer({
    actor: args.proposer,
    action,
    key: args.key,
    widening: diff.widening,
    removesChannelRefusal,
  });
  if (!authResult.allowed) {
    throw new OperationError(
      'forbidden',
      authResult.reason ?? `Not authorized to ${action} ${args.key.kind}/${args.key.instanceId}.`,
      403
    );
  }

  const inputHash = policyDigest([
    'openkit.config-apply.v1',
    args.key,
    args.expectedRevisionId,
    remove ? 'remove' : args.descriptor.computeDocumentDigest(parsedDoc as TDoc),
    args.rollbackSourceRevisionId ?? null,
  ]);

  const published = publishConfigRevisionInTx(args.tx, args.descriptor, {
    key: args.key,
    expectedRevisionId: args.expectedRevisionId,
    document: parsedDoc,
    remove,
    proposer: args.proposer,
    reason: args.reason,
    decisionId: args.decisionId,
    auditEventId: args.auditEventId,
    publishedAt: args.publishedAt,
    targetGeneration: args.targetGeneration,
    requestKey: args.requestKey,
    inputHash,
    rollbackSourceRevisionId: args.rollbackSourceRevisionId ?? null,
  });

  return {
    revision: published.revision,
    diff: { ...diff, warnings },
    warnings,
    replayed: published.replayed,
  };
}
