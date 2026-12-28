import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ConfigEntityKey, ConfigKindId } from '@openkit/config-schema';
import { allocateEntityId, compareCodeUnits, isEntityId } from '@openkit/protocol';
import type { ReleaseWorkerImageResolution } from '../diagnostics/release-identity.js';
import { OperationError } from '../operation-error-core.js';
import type { StorageWriteTx } from '../storage/core-write-operation-table.js';
import { findConfigTemplateFile } from '../storage/fs-layout.js';
import {
  type AnyConfigKindDescriptor,
  agentKindDescriptor,
  gatewayKindDescriptor,
  internalRolesKindDescriptor,
  modelCatalogKindDescriptor,
  modelPresetsKindDescriptor,
  providerKindDescriptor,
  serverRuntimeKindDescriptor,
} from './config-kind-descriptors.js';
import {
  type ConfigKindDescriptor,
  type ConfigSqlHandle,
  type ConfigStoredRevision,
  parseStrictConfigJsonc,
} from './config-spine-contract.js';
import { initializeConfigRevisionInTx, readConfigHeadInTx } from './config-spine-sql.js';

/**
 * Provider templates shipped strictly as opt-in `.example` references, never active first-boot
 * Server profiles (matches `storage/fs-layout.ts` `EXAMPLE_PROVIDER_TEMPLATE_FILES`).
 */
const EXAMPLE_PROVIDER_TEMPLATE_FILES: ReadonlySet<string> = new Set([
  'openai-compatible-custom.provider.jsonc',
  'openai-flagship.provider.jsonc',
  'openai-codex-subscription.provider.jsonc',
]);

const DEFAULT_DEV_WORKER_IMAGE_REF = 'openkit/worker-runtimes:dev';

/** One validated shipped Server configuration default ready for fresh Core SQLite initialization. */
export interface VerifiedShippedCoreDefault {
  readonly key: ConfigEntityKey;
  readonly descriptor: AnyConfigKindDescriptor;
  readonly document: unknown;
  readonly reason: string;
}

function wrapWriteTx(tx: StorageWriteTx): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: (sql: string, ...params: unknown[]) => tx.run(sql, ...params),
  };
}

function stripEmptyExtensions(raw: Record<string, unknown>): Record<string, unknown> {
  if (!('extensions' in raw)) return raw;
  const ext = raw.extensions;
  if (ext && typeof ext === 'object' && !Array.isArray(ext)) {
    const entries = Object.entries(ext as Record<string, unknown>);
    if (entries.length === 0) {
      const { extensions: _empty, ...rest } = raw;
      return rest;
    }
    if ('schemaVersion' in ext) return raw;
    return { ...raw, extensions: { schemaVersion: 1, ...(ext as Record<string, unknown>) } };
  }
  return raw;
}

function readStrictTemplateObject(filePath: string, sourceName: string): Record<string, unknown> {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    throw new OperationError(
      'recovery_required',
      `Missing shipped Server configuration template: ${sourceName}.`,
      500
    );
  }
  const parsed = parseStrictConfigJsonc(readFileSync(filePath, 'utf8'), undefined, sourceName);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OperationError(
      'recovery_required',
      `Shipped Server configuration template ${sourceName} must be a JSONC object.`,
      500
    );
  }
  return parsed as Record<string, unknown>;
}

/** Extracts only `server.runtime` fields from the shipped server template (never Boot selectors). */
function extractShippedServerRuntimeDocument(
  rawServer: Record<string, unknown>
): Record<string, unknown> {
  const rawServerBlock = (rawServer.server ?? {}) as Record<string, unknown>;
  const rawNanohost = (rawServer.nanohost ?? {}) as Record<string, unknown>;
  const rawPolicy = (rawServer.policy ?? {}) as Record<string, unknown>;

  const runtimeServer: Record<string, unknown> = {};
  if (rawServerBlock.fileReserveBytes !== undefined) {
    runtimeServer.fileReserveBytes = rawServerBlock.fileReserveBytes;
  }
  if (rawServerBlock.cors !== undefined) runtimeServer.cors = rawServerBlock.cors;
  if (rawServerBlock.publicBaseUrl !== undefined) {
    runtimeServer.publicBaseUrl = rawServerBlock.publicBaseUrl;
  }

  const runtimeNanohost: Record<string, unknown> = {};
  if (rawNanohost.maxSandboxes !== undefined) {
    runtimeNanohost.maxSandboxes = rawNanohost.maxSandboxes;
  }
  if (rawNanohost.maxActiveTurnsPerSandbox !== undefined) {
    runtimeNanohost.maxActiveTurnsPerSandbox = rawNanohost.maxActiveTurnsPerSandbox;
  }

  return {
    schemaVersion: 1,
    ...(rawServer.auth !== undefined ? { auth: rawServer.auth } : {}),
    ...(Object.keys(runtimeServer).length > 0 ? { server: runtimeServer } : {}),
    ...(rawServer.defaults !== undefined ? { defaults: rawServer.defaults } : {}),
    ...(rawServer.security !== undefined ? { security: rawServer.security } : {}),
    ...(rawPolicy.workDataCapture !== undefined
      ? { workDataCapture: rawPolicy.workDataCapture }
      : {}),
    ...(rawServer.appUpdate !== undefined ? { appUpdate: rawServer.appUpdate } : {}),
    ...(rawServer.knowledgeMounts !== undefined
      ? { knowledgeMounts: rawServer.knowledgeMounts }
      : {}),
    ...(rawServer.knowledgeMaintenance !== undefined
      ? { knowledgeMaintenance: rawServer.knowledgeMaintenance }
      : {}),
    ...(Object.keys(runtimeNanohost).length > 0 ? { nanohost: runtimeNanohost } : {}),
  };
}

function buildShippedProviderV2Document(
  rawProvider: Record<string, unknown>,
  sourceName: string
): Record<string, unknown> {
  const rawExtensions = (rawProvider.extensions ?? {}) as Record<string, unknown>;
  const openkitExt = (rawExtensions.openkit ?? {}) as Record<string, unknown>;
  const subAcc = openkitExt.subscriptionAccount as { accountSlotId?: string } | undefined;
  const localBackend = openkitExt.localBackend as { backendId?: string } | undefined;

  let credentialSource: Record<string, unknown>;
  if (subAcc?.accountSlotId) {
    const idOrVendor = String(rawProvider.vendor ?? rawProvider.id ?? '')
      .toLowerCase()
      .replaceAll('_', '-');
    credentialSource = {
      kind: 'subscription',
      subscriptionProviderId: idOrVendor.includes('xai') ? 'xai' : 'openai-codex',
      accountSlotId: subAcc.accountSlotId,
    };
  } else if (localBackend?.backendId) {
    credentialSource = {
      kind: 'local-backend',
      backendId: localBackend.backendId,
    };
  } else if (typeof rawProvider.secretRef === 'string' && rawProvider.secretRef.length > 0) {
    // Each fresh deployment receives its own independent Vault candidate reference.
    credentialSource = {
      kind: 'vault-key',
      secretRef: `vault://${allocateEntityId('vault')}`,
    };
  } else {
    credentialSource = { kind: 'none' };
  }

  if (typeof rawProvider.id !== 'string' || rawProvider.id.trim().length === 0) {
    throw new OperationError(
      'recovery_required',
      `Shipped Provider template ${sourceName} is missing a valid id.`,
      500
    );
  }
  const kind = rawProvider.kind === 'gateway' ? 'llm-gateway' : rawProvider.kind;
  return {
    schemaVersion: 2,
    id: rawProvider.id,
    kind,
    ...(rawProvider.category !== undefined ? { category: rawProvider.category } : {}),
    ...(rawProvider.vendor !== undefined ? { vendor: rawProvider.vendor } : {}),
    displayName: rawProvider.displayName,
    ...(rawProvider.baseUrl !== undefined ? { baseUrl: rawProvider.baseUrl } : {}),
    models: rawProvider.models,
    ...(rawProvider.defaultModel !== undefined ? { defaultModel: rawProvider.defaultModel } : {}),
    ...(rawProvider.modelMetadata !== undefined
      ? { modelMetadata: rawProvider.modelMetadata }
      : {}),
    credentialSource,
  };
}

function buildShippedAgentV2Document(
  rawAgent: Record<string, unknown>,
  sourceName: string,
  pinnedWorkerImageRef: string | null
): Record<string, unknown> {
  const runtime = (rawAgent.runtime ?? {}) as Record<string, unknown>;
  if ('command' in runtime && runtime.command !== undefined) {
    throw new OperationError(
      'recovery_required',
      `Shipped Agent template ${sourceName} declares forbidden runtime.command.`,
      500
    );
  }
  const rawImage = runtime.image as Record<string, unknown> | undefined;
  const image =
    pinnedWorkerImageRef &&
    rawImage &&
    rawImage.kind === 'reference' &&
    rawImage.ref === DEFAULT_DEV_WORKER_IMAGE_REF
      ? { ...rawImage, ref: pinnedWorkerImageRef }
      : runtime.image;

  return {
    schemaVersion: 2,
    ...(rawAgent.requiredFeatures !== undefined
      ? { requiredFeatures: rawAgent.requiredFeatures }
      : {}),
    id: rawAgent.id,
    displayName: rawAgent.displayName,
    ...(rawAgent.defaultProfileId !== undefined
      ? { defaultProfileId: rawAgent.defaultProfileId }
      : {}),
    models: rawAgent.models,
    ...(rawAgent.profiles !== undefined ? { profiles: rawAgent.profiles } : {}),
    runtime: {
      adapter: runtime.adapter,
      kind: runtime.kind,
      ...(runtime.version !== undefined ? { version: runtime.version } : {}),
      ...(runtime.environment !== undefined ? { environment: runtime.environment } : {}),
      binaries: runtime.binaries,
      image,
    },
    ...(rawAgent.sandbox !== undefined ? { sandbox: rawAgent.sandbox } : {}),
    ...(rawAgent.skills !== undefined ? { skills: rawAgent.skills } : {}),
    ...(rawAgent.mcp !== undefined ? { mcp: rawAgent.mcp } : {}),
    ...(rawAgent.workspace !== undefined ? { workspace: rawAgent.workspace } : {}),
  };
}

function serverKey(kind: ConfigKindId, instanceId: string): ConfigEntityKey {
  return { scopeKind: 'server', ownerId: 'server', kind, instanceId };
}

/**
 * Loads and strictly validates all shipped Server configuration defaults from committed template
 * assets through the active S2 descriptors before any Core SQLite transaction begins (S2 §§4.6–4.7).
 */
export function loadVerifiedShippedCoreDefaults(
  releaseWorkerImage?: ReleaseWorkerImageResolution
): readonly VerifiedShippedCoreDefault[] {
  const serverTemplatePath = findConfigTemplateFile('server.jsonc');
  if (!serverTemplatePath) {
    throw new OperationError(
      'recovery_required',
      'Missing committed shipped Server configuration templates (data-templates/config).',
      500
    );
  }
  const configTemplateRoot = dirname(serverTemplatePath);
  const pinnedWorkerImageRef =
    releaseWorkerImage?.status === 'pinned' ? releaseWorkerImage.reference : null;

  const defaults: VerifiedShippedCoreDefault[] = [];
  const addVerified = <K extends ConfigKindId, TDoc>(
    key: ConfigEntityKey,
    descriptor: ConfigKindDescriptor<K, TDoc>,
    rawDocument: unknown,
    reason: string
  ): void => {
    const parsed = descriptor.parseDocument(rawDocument, key).document;
    defaults.push({
      key,
      descriptor: descriptor as unknown as AnyConfigKindDescriptor,
      document: parsed,
      reason,
    });
  };

  // 1. Mandatory Server singleton defaults.
  addVerified(
    serverKey('server.runtime', 'default'),
    serverRuntimeKindDescriptor,
    extractShippedServerRuntimeDocument(
      readStrictTemplateObject(join(configTemplateRoot, 'server.jsonc'), 'server.jsonc')
    ),
    'Fresh Core initialization with shipped server.runtime defaults.'
  );
  addVerified(
    serverKey('gateway', 'default'),
    gatewayKindDescriptor,
    stripEmptyExtensions(
      readStrictTemplateObject(join(configTemplateRoot, 'gateway.jsonc'), 'gateway.jsonc')
    ),
    'Fresh Core initialization with shipped gateway defaults.'
  );
  const rawModelPresets = stripEmptyExtensions(
    readStrictTemplateObject(join(configTemplateRoot, 'model-presets.jsonc'), 'model-presets.jsonc')
  );
  if (
    Array.isArray(rawModelPresets.requiredFeatures) &&
    rawModelPresets.requiredFeatures.length === 0
  ) {
    delete rawModelPresets.requiredFeatures;
  }
  addVerified(
    serverKey('model-presets', 'default'),
    modelPresetsKindDescriptor,
    rawModelPresets,
    'Fresh Core initialization with shipped model-presets defaults.'
  );
  addVerified(
    serverKey('model-catalog', 'default'),
    modelCatalogKindDescriptor,
    stripEmptyExtensions(
      readStrictTemplateObject(
        join(configTemplateRoot, 'model-catalog.jsonc'),
        'model-catalog.jsonc'
      )
    ),
    'Fresh Core initialization with shipped model-catalog defaults.'
  );
  addVerified(
    serverKey('internal-roles', 'default'),
    internalRolesKindDescriptor,
    stripEmptyExtensions(
      readStrictTemplateObject(
        join(configTemplateRoot, 'internal-role-profiles.jsonc'),
        'internal-role-profiles.jsonc'
      )
    ),
    'Fresh Core initialization with shipped internal-roles defaults.'
  );

  // 2. Active shipped Provider templates (excluding opt-in .example templates).
  const providersDir = join(configTemplateRoot, 'providers');
  if (!existsSync(providersDir) || !statSync(providersDir).isDirectory()) {
    throw new OperationError(
      'recovery_required',
      'Missing shipped Provider templates directory (data-templates/config/providers).',
      500
    );
  }
  const providerFiles = readdirSync(providersDir)
    .filter(
      (name) => name.endsWith('.provider.jsonc') && !EXAMPLE_PROVIDER_TEMPLATE_FILES.has(name)
    )
    .sort(compareCodeUnits);
  const seenProviderIds = new Set<string>();
  for (const fileName of providerFiles) {
    const raw = readStrictTemplateObject(join(providersDir, fileName), `providers/${fileName}`);
    const doc = buildShippedProviderV2Document(raw, `providers/${fileName}`);
    const id = String(doc.id);
    if (seenProviderIds.has(id)) {
      throw new OperationError(
        'recovery_required',
        `Duplicate shipped Provider id "${id}" in data-templates/config/providers.`,
        500
      );
    }
    seenProviderIds.add(id);
    addVerified(
      serverKey('provider', id),
      providerKindDescriptor,
      doc,
      `Fresh Core initialization with shipped Provider default "${id}".`
    );
  }

  // 3. Active shipped Agent templates (never includes any test simulator).
  const agentsDir = join(configTemplateRoot, 'agents');
  if (!existsSync(agentsDir) || !statSync(agentsDir).isDirectory()) {
    throw new OperationError(
      'recovery_required',
      'Missing shipped Agent templates directory (data-templates/config/agents).',
      500
    );
  }
  const agentFiles = readdirSync(agentsDir)
    .filter((name) => name.endsWith('.agent.jsonc'))
    .sort(compareCodeUnits);
  const seenAgentIds = new Set<string>();
  for (const fileName of agentFiles) {
    const raw = readStrictTemplateObject(join(agentsDir, fileName), `agents/${fileName}`);
    const doc = buildShippedAgentV2Document(raw, `agents/${fileName}`, pinnedWorkerImageRef);
    const id = String(doc.id);
    if (seenAgentIds.has(id)) {
      throw new OperationError(
        'recovery_required',
        `Duplicate shipped Agent id "${id}" in data-templates/config/agents.`,
        500
      );
    }
    seenAgentIds.add(id);
    addVerified(
      serverKey('agent', id),
      agentKindDescriptor,
      doc,
      `Fresh Core initialization with shipped Agent default "${id}".`
    );
  }

  return defaults;
}

/**
 * Atomically initializes verified shipped Server defaults inside a fresh Core database transaction
 * using `origin: 'shipped-defaults'`, the verified Data Root `deploymentId`, and the real
 * `core.initialize` Audit event recorded in the same transaction (`S2 §§4.6–4.7, 5.4`).
 *
 * Refuses any Core database that already contains Server configuration revisions or heads so an
 * existing root or intentional removal can never be overwritten or re-manufactured.
 */
export function initializeFreshCoreShippedDefaultsInTx(
  tx: StorageWriteTx,
  input: {
    readonly deploymentId: string;
    readonly auditEventId: string;
    readonly publishedAt: string;
    readonly defaults: readonly VerifiedShippedCoreDefault[];
  }
): readonly ConfigStoredRevision<unknown>[] {
  const deploymentId = input.deploymentId.trim();
  if (!deploymentId) {
    throw new OperationError(
      'recovery_required',
      'Fresh Core shipped defaults require a non-empty deploymentId.',
      500
    );
  }
  if (!isEntityId('aud', input.auditEventId)) {
    throw new OperationError(
      'recovery_required',
      'Fresh Core shipped defaults require a valid core.initialize auditEventId.',
      500
    );
  }
  const initAudit = tx.get<{
    readonly action: string;
    readonly outcome: string;
    readonly workspace_id: string | null;
  }>(
    `SELECT action, outcome, workspace_id
     FROM audit_events
     WHERE audit_event_id = ?`,
    input.auditEventId
  );
  if (
    !initAudit ||
    initAudit.action !== 'core.initialize' ||
    initAudit.outcome !== 'succeeded' ||
    initAudit.workspace_id !== null
  ) {
    throw new OperationError(
      'recovery_required',
      'Fresh Core shipped defaults require a committed core.initialize Audit event in Core.',
      500
    );
  }

  const existingHeads = tx.get<{ readonly count: number }>(
    `SELECT COUNT(*) AS count FROM config_heads WHERE scope_kind = 'server'`
  );
  const existingRevisions = tx.get<{ readonly count: number }>(
    `SELECT COUNT(*) AS count FROM config_revisions WHERE scope_kind = 'server'`
  );
  if (Number(existingHeads?.count ?? 0) > 0 || Number(existingRevisions?.count ?? 0) > 0) {
    throw new OperationError(
      'config_revision_conflict',
      'Refusing to initialize shipped defaults on a Core database with existing configuration history.',
      409
    );
  }

  const sql = wrapWriteTx(tx);
  const initialized: ConfigStoredRevision<unknown>[] = [];
  for (const entry of input.defaults) {
    const rev = initializeConfigRevisionInTx(sql, entry.descriptor, {
      key: entry.key,
      origin: 'shipped-defaults',
      document: entry.document,
      auditEventId: input.auditEventId,
      publishedAt: input.publishedAt,
      targetGeneration: deploymentId,
      reason: entry.reason,
    });
    const verified = readConfigHeadInTx(sql, entry.descriptor, entry.key);
    if (!verified || verified.revisionId !== rev.revisionId) {
      throw new OperationError(
        'recovery_required',
        `Fresh Core shipped default ${entry.key.kind}/${entry.key.instanceId} failed post-init verification.`,
        500
      );
    }
    initialized.push(verified);
  }
  return initialized;
}
