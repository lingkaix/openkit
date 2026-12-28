import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  AgentConfigV2Schema,
  type BootV1,
  formatSubscriptionInstanceId,
  GatewayConfigV1Schema,
  InternalRolesConfigV1WriteSchema,
  LocalAiBackendConfigV1Schema,
  ModelCatalogConfigV1Schema,
  ModelPresetsConfigV1Schema,
  ProviderConfigV2Schema,
  ServerRuntimeConfigV1Schema,
  SupplyCatalogConfigV2Schema,
  UserPreferencesConfigV1Schema,
  WorkspaceDataSourcesConfigV2Schema,
  WorkspaceSettingsConfigV2Schema,
} from '@openkit/config-schema';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  ensureSupplyCatalogSchema,
  proposeSkillCandidateInTx,
  supplyCatalogKindDescriptor,
} from '../catalog/supply-catalog-sql.js';
import { snapshotFile } from '../generative-kernel/snapshots.js';
import {
  ensureProviderSubscriptionAccountsSchema,
  upsertSubscriptionAccountObservationInTx,
} from '../llm/provider-subscription-sql.js';
import { OperationError } from '../operation-error-core.js';
import { writeFileAtomic } from '../storage/atomic-file-write.js';
import { coreDbPath, userDbPath } from '../storage/fs-layout.js';
import { getChannelRefusalShutdownFence } from '../workspace/channel-refusal.js';
import { bootConfigPath, loadBootConfig } from './boot-config.js';
import {
  agentKindDescriptor,
  gatewayKindDescriptor,
  internalRolesKindDescriptor,
  localAiKindDescriptor,
  modelCatalogKindDescriptor,
  modelPresetsKindDescriptor,
  providerKindDescriptor,
  serverRuntimeKindDescriptor,
  subscriptionKindDescriptor,
  userPreferencesKindDescriptor,
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from './config-kind-descriptors.js';
import { type ConfigSqlHandle, parseStrictConfigJsonc } from './config-spine-contract.js';
import {
  ensureConfigSpineSchema,
  initializeConfigRevisionInTx,
  readConfigHeadIdInTx,
} from './config-spine-sql.js';

/** Required baseline layout marker proving an admitted v0.2.0 a1 Data Root (not pre-baseline). */
export const ADMITTED_A1_LAYOUT_VERSION = 1;

/** Metadata for one retained Light App snapshot pair `snapshots/<id>.{sqlite,json}` (R1 #4). */
export interface RetainedLightAppSnapshotMetadata {
  readonly schemaVersion: 1;
  readonly snapshotId: string;
  readonly workspaceId: string;
  readonly appId: string;
  readonly createdAt: string;
  readonly reason: string;
  readonly kernelFormatVersion: number;
  readonly appRevision: number;
  readonly schemaRevision: number;
  readonly definitionDigest: string;
  readonly sqliteSha256: string;
  readonly sqliteByteLength: number;
}

/** Conversion evidence binding an original Light App snapshot digest to its resealed counterpart. */
export interface ResealedLightAppSnapshotProof {
  readonly workspaceId: string;
  readonly appId: string;
  readonly snapshotId: string;
  readonly oldSqliteSha256: string;
  readonly newSqliteSha256: string;
  readonly definitionDigest: string;
  readonly oldKernelFormatVersion: number;
  readonly newKernelFormatVersion: number;
}

/** Non-secret boot field summary surfaced for the operator to provision `config/boot.jsonc`. */
export interface ExtractedBootFieldsSummary {
  readonly mode?: 'local' | 'server' | undefined;
  readonly serverBind?:
    | { readonly host?: string | undefined; readonly port?: number | undefined }
    | undefined;
  readonly vaultKeyFilePath?: string | undefined;
  readonly nanohostPresent: boolean;
  readonly retiredDiscordPresent: boolean;
}

/**
 * Transactional SQLite runner supplied by the stopped-root storage owner (`storage/boot-preparation`
 * or offline converter entry) so `a1-root-converter` never opens database handles on Main.
 */
export interface StoppedRootSqlRunner {
  runInTransaction<T>(dbPath: string, fn: (tx: ConfigSqlHandle) => T): T;
  resolveWorkspaceDbPath(dataRoot: string, workspaceId: string): string;
}

/** Input contract for the isolated stopped one-time a1 Data Root converter (S2 §5.4). */
export interface ConvertA1DataRootOptions {
  /** Frozen source Data Root (must already be on the admitted v0.2.0 baseline, Core stopped). */
  readonly sourceRoot: string;
  /** Verified synchronized private recovery copy (must be distinct from source and candidate). */
  readonly recoveryCopyRoot: string;
  /** Private staging candidate directory built from the frozen source. */
  readonly candidateRoot: string;
  /** Stopped-root transactional SQL runner owned by the storage layer. */
  readonly sqlRunner: StoppedRootSqlRunner;
  /** Operator-provisioned boot document checked (never written by Core) on the candidate. */
  readonly operatorBootConfig?: BootV1 | undefined;
  /** Audited conversion request identity and timestamp. */
  readonly conversionAuditEventId: string;
  readonly convertedAt: string;
  /** Target kernel format version for resealed Light App snapshots (default 2). */
  readonly targetAppKernelFormatVersion?: number | undefined;
  /** Existing App owner callback publishing the automatic pre-change snapshot before kernel change. */
  readonly publishPreChangeAppSnapshot?: (args: {
    readonly workspaceId: string;
    readonly appId: string;
    readonly appDir: string;
  }) => RetainedLightAppSnapshotMetadata;
  /** Light App owner hook transforming a staged Light App SQLite file in place to the current kernel format. */
  readonly convertLightAppSqlite: (args: {
    readonly sqlitePath: string;
    readonly metadata: RetainedLightAppSnapshotMetadata;
    readonly definitionJson: string;
    readonly targetKernelFormatVersion: number;
  }) => void;
  /** Current rollback reader verifier ensuring each resealed pair + definition opens cleanly. */
  readonly verifyConvertedSnapshotRollback?: (args: {
    readonly sqlitePath: string;
    readonly metadata: RetainedLightAppSnapshotMetadata;
    readonly definitionJson: string;
  }) => void;
}

/** Complete summary of one stopped a1 Data Root conversion run in private staging. */
export interface A1ConversionResult {
  readonly deploymentId: string;
  readonly extractedBoot: ExtractedBootFieldsSummary;
  readonly convertedServerKinds: readonly string[];
  readonly convertedWorkspaceIds: readonly string[];
  readonly convertedUserIds: readonly string[];
  readonly resealedAppSnapshots: readonly ResealedLightAppSnapshotProof[];
  readonly retiredObsoleteFiles: readonly string[];
  readonly warnings: readonly string[];
}

function readJsoncFileStrict(filePath: string): Record<string, unknown> {
  return parseStrictConfigJsonc(readFileSync(filePath, 'utf8'), undefined, filePath);
}

/**
 * Verifies the frozen source Data Root is stopped, on the admitted v0.2.0 baseline, has no
 * live-only Channel refusal hold, and has a distinct verified recovery copy (S2 §5.4 step 1).
 */
export function verifyFrozenA1Source(options: {
  readonly sourceRoot: string;
  readonly recoveryCopyRoot: string;
  readonly candidateRoot: string;
}): { readonly deploymentId: string } {
  if (
    options.sourceRoot === options.recoveryCopyRoot ||
    options.sourceRoot === options.candidateRoot ||
    options.recoveryCopyRoot === options.candidateRoot
  ) {
    throw new OperationError(
      'invalid_request',
      'sourceRoot, recoveryCopyRoot, and candidateRoot must be three distinct directories.',
      400
    );
  }

  // Step 1a: live-only Channel refusal holds cutover until durably established in W.
  const liveFence = getChannelRefusalShutdownFence(options.sourceRoot);
  const liveOnly = liveFence.listLiveOnlyRefusals();
  if (liveOnly.length > 0) {
    throw new OperationError(
      'live_channel_refusal_hold',
      `Cutover held: live-only Channel refusal blocks exist without durable W proof for: ${liveOnly.join(', ')}.`,
      409
    );
  }

  // Step 1b: refuse live lock (Core must be stopped).
  const lockPath = join(options.sourceRoot, 'server', 'runtime', 'nanocore.lock');
  if (existsSync(lockPath)) {
    throw new OperationError(
      'data_root_locked',
      'Refusing a1 conversion: live server/runtime/nanocore.lock is present (stop Core first).',
      409
    );
  }

  // Step 1c: prove admitted v0.2.0 baseline (refuse pre-baseline / unknown roots unchanged).
  const layoutPath = join(options.sourceRoot, 'server', 'layout.json');
  if (!existsSync(layoutPath)) {
    throw new OperationError(
      'pre_baseline_root_refused',
      'Refusing conversion: missing server/layout.json (not an admitted v0.2.0 baseline root).',
      409
    );
  }
  const layout = JSON.parse(readFileSync(layoutPath, 'utf8')) as Record<string, unknown>;
  if (
    layout.layoutVersion !== ADMITTED_A1_LAYOUT_VERSION ||
    typeof layout.deploymentId !== 'string' ||
    layout.deploymentId.length === 0
  ) {
    throw new OperationError(
      'pre_baseline_root_refused',
      'Refusing conversion: server/layout.json does not prove an admitted v0.2.0 baseline.',
      409
    );
  }

  // Step 1d: verify private recovery copy exists and holds matching layout identity.
  const recoveryLayoutPath = join(options.recoveryCopyRoot, 'server', 'layout.json');
  if (!existsSync(recoveryLayoutPath)) {
    throw new OperationError(
      'missing_recovery_copy',
      'Refusing conversion: verified private recovery copy with server/layout.json is required before mutating anything.',
      409
    );
  }
  const recoveryLayout = JSON.parse(readFileSync(recoveryLayoutPath, 'utf8')) as Record<
    string,
    unknown
  >;
  if (recoveryLayout.deploymentId !== layout.deploymentId) {
    throw new OperationError(
      'recovery_copy_mismatch',
      'Refusing conversion: recovery copy deploymentId does not match the frozen source root.',
      409
    );
  }

  return { deploymentId: layout.deploymentId };
}

/**
 * Verifies one retained Light App snapshot pair `snapshots/<id>.{sqlite,json}` and its historical
 * `definitions/<sha256>.json`, stages a converted SQLite copy, reseals it with its OWN digest and
 * current kernel format under the SAME snapshot ID, and verifies rollback readability (R1 #4).
 */
export function convertAndResealLightAppSnapshots(args: {
  readonly workspaceId: string;
  readonly appId: string;
  readonly sourceAppDir: string;
  readonly candidateAppDir: string;
  readonly recoveryOriginalsAppDir: string;
  readonly targetKernelFormatVersion: number;
  readonly publishPreChangeAppSnapshot?: ConvertA1DataRootOptions['publishPreChangeAppSnapshot'];
  readonly convertLightAppSqlite: ConvertA1DataRootOptions['convertLightAppSqlite'];
  readonly verifyConvertedSnapshotRollback?: ConvertA1DataRootOptions['verifyConvertedSnapshotRollback'];
}): readonly ResealedLightAppSnapshotProof[] {
  const sourceSnapshotsDir = join(args.sourceAppDir, 'snapshots');
  const sourceDefinitionsDir = join(args.sourceAppDir, 'definitions');
  const candidateSnapshotsDir = join(args.candidateAppDir, 'snapshots');
  const candidateDefinitionsDir = join(args.candidateAppDir, 'definitions');
  const recoverySnapshotsDir = join(args.recoveryOriginalsAppDir, 'snapshots');
  const recoveryDefinitionsDir = join(args.recoveryOriginalsAppDir, 'definitions');

  mkdirSync(candidateSnapshotsDir, { recursive: true });
  mkdirSync(candidateDefinitionsDir, { recursive: true });
  mkdirSync(recoverySnapshotsDir, { recursive: true });
  mkdirSync(recoveryDefinitionsDir, { recursive: true });

  // Publish automatic consistent pre-change snapshot BEFORE kernel change (failure stops conversion!).
  const extraPreChangeSnapshots: RetainedLightAppSnapshotMetadata[] = [];
  if (args.publishPreChangeAppSnapshot) {
    const autoMeta = args.publishPreChangeAppSnapshot({
      workspaceId: args.workspaceId,
      appId: args.appId,
      appDir: args.sourceAppDir,
    });
    extraPreChangeSnapshots.push(autoMeta);
    // Protect the automatic pre-change snapshot byte-exact in recovery originals!
    const snapDbName = snapshotFile(autoMeta.snapshotId);
    const srcSql = join(sourceSnapshotsDir, snapDbName);
    const srcJson = join(sourceSnapshotsDir, `${autoMeta.snapshotId}.json`);
    if (existsSync(srcSql) && !existsSync(join(recoverySnapshotsDir, snapDbName))) {
      copyFileSync(srcSql, join(recoverySnapshotsDir, snapDbName));
    }
    if (
      existsSync(srcJson) &&
      !existsSync(join(recoverySnapshotsDir, `${autoMeta.snapshotId}.json`))
    ) {
      copyFileSync(srcJson, join(recoverySnapshotsDir, `${autoMeta.snapshotId}.json`));
    }
  }

  if (!existsSync(sourceSnapshotsDir)) {
    return [];
  }

  const jsonFiles = readdirSync(sourceSnapshotsDir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  const proofs: ResealedLightAppSnapshotProof[] = [];

  for (const metaFilename of jsonFiles) {
    const snapshotId = metaFilename.slice(0, -'.json'.length);
    const snapDbName = snapshotFile(snapshotId);
    const sourceMetaPath = join(sourceSnapshotsDir, metaFilename);
    const sourceSqlitePath = join(sourceSnapshotsDir, snapDbName);

    if (!existsSync(sourceSqlitePath)) {
      throw new OperationError(
        'damaged_app_snapshot',
        `Light App snapshot "${snapshotId}" is missing its SQLite file.`,
        409
      );
    }

    const meta = JSON.parse(
      readFileSync(sourceMetaPath, 'utf8')
    ) as RetainedLightAppSnapshotMetadata;
    if (
      meta.schemaVersion !== 1 ||
      meta.snapshotId !== snapshotId ||
      meta.workspaceId !== args.workspaceId ||
      meta.appId !== args.appId
    ) {
      throw new OperationError(
        'damaged_app_snapshot',
        `Light App snapshot "${snapshotId}" metadata identity mismatch.`,
        409
      );
    }

    // Verify old seal over exact original SQLite bytes (never trust unverified bytes).
    const originalBytes = readFileSync(sourceSqlitePath);
    const actualOldDigest = `sha256:${sha256Hex(originalBytes)}`;
    if (
      actualOldDigest !== meta.sqliteSha256 ||
      originalBytes.byteLength !== meta.sqliteByteLength
    ) {
      throw new OperationError(
        'damaged_app_snapshot',
        `Light App snapshot "${snapshotId}" failed original seal verification (expected ${meta.sqliteSha256}/${meta.sqliteByteLength}B, got ${actualOldDigest}/${originalBytes.byteLength}B).`,
        409
      );
    }

    // Verify and retain the exact historical definitions/<sha256>.json even when no live App selects it!
    const defHex = meta.definitionDigest.startsWith('sha256:')
      ? meta.definitionDigest.slice('sha256:'.length)
      : meta.definitionDigest;
    const sourceDefPath = join(sourceDefinitionsDir, `${defHex}.json`);
    if (!existsSync(sourceDefPath)) {
      throw new OperationError(
        'missing_app_definition',
        `Light App snapshot "${snapshotId}" references missing historical definition ${meta.definitionDigest}.`,
        409
      );
    }
    const defBytes = readFileSync(sourceDefPath);
    const actualDefDigest = `sha256:${sha256Hex(defBytes)}`;
    if (actualDefDigest !== meta.definitionDigest) {
      throw new OperationError(
        'damaged_app_definition',
        `Historical definition ${meta.definitionDigest} failed digest verification.`,
        409
      );
    }
    const definitionJson = defBytes.toString('utf8');

    // Protect original definition byte-exact in recovery originals and copy into candidate.
    const recoveryDefPath = join(recoveryDefinitionsDir, `${defHex}.json`);
    if (!existsSync(recoveryDefPath)) copyFileSync(sourceDefPath, recoveryDefPath);
    copyFileSync(sourceDefPath, join(candidateDefinitionsDir, `${defHex}.json`));

    // Separate inspection of interrupted file publication vs SQL on resume:
    // If candidate already holds a fully verified resealed pair for this snapshotId, reuse it without duplicating!
    const candSqlitePath = join(candidateSnapshotsDir, snapDbName);
    const candMetaPath = join(candidateSnapshotsDir, `${snapshotId}.json`);
    if (existsSync(candSqlitePath) && existsSync(candMetaPath)) {
      const existingCandMeta = JSON.parse(
        readFileSync(candMetaPath, 'utf8')
      ) as RetainedLightAppSnapshotMetadata;
      const existingCandBytes = readFileSync(candSqlitePath);
      const existingCandDigest = `sha256:${sha256Hex(existingCandBytes)}`;
      if (
        existingCandMeta.snapshotId === snapshotId &&
        existingCandMeta.kernelFormatVersion === args.targetKernelFormatVersion &&
        existingCandMeta.sqliteSha256 === existingCandDigest &&
        existingCandMeta.sqliteByteLength === existingCandBytes.byteLength
      ) {
        args.verifyConvertedSnapshotRollback?.({
          sqlitePath: candSqlitePath,
          metadata: existingCandMeta,
          definitionJson,
        });
        proofs.push({
          workspaceId: args.workspaceId,
          appId: args.appId,
          snapshotId,
          oldSqliteSha256: meta.sqliteSha256,
          newSqliteSha256: existingCandDigest,
          definitionDigest: meta.definitionDigest,
          oldKernelFormatVersion: meta.kernelFormatVersion,
          newKernelFormatVersion: existingCandMeta.kernelFormatVersion,
        });
        continue;
      }
    }

    // Build current-format counterpart ONLY in private staging, preserving original snapshot ID.
    const stagingSqlitePath = join(candidateSnapshotsDir, `.${snapshotId}.staging.db`);
    copyFileSync(sourceSqlitePath, stagingSqlitePath);
    args.convertLightAppSqlite({
      sqlitePath: stagingSqlitePath,
      metadata: meta,
      definitionJson,
      targetKernelFormatVersion: args.targetKernelFormatVersion,
    });

    const convertedBytes = readFileSync(stagingSqlitePath);
    const newSqliteSha256 = `sha256:${sha256Hex(convertedBytes)}`;
    const resealedMeta: RetainedLightAppSnapshotMetadata = {
      ...meta,
      kernelFormatVersion: args.targetKernelFormatVersion,
      sqliteSha256: newSqliteSha256,
      sqliteByteLength: convertedBytes.byteLength,
    };

    // Publish converted SQLite and NEW seal under the exact original snapshot ID.
    writeFileAtomic(candSqlitePath, convertedBytes);
    writeFileAtomic(candMetaPath, `${JSON.stringify(resealedMeta, null, 2)}\n`);
    rmSync(stagingSqlitePath, { force: true });

    // Verify current rollback reader accepts the converted pair + historical definition BEFORE swap!
    args.verifyConvertedSnapshotRollback?.({
      sqlitePath: candSqlitePath,
      metadata: resealedMeta,
      definitionJson,
    });

    proofs.push({
      workspaceId: args.workspaceId,
      appId: args.appId,
      snapshotId,
      oldSqliteSha256: meta.sqliteSha256,
      newSqliteSha256,
      definitionDigest: meta.definitionDigest,
      oldKernelFormatVersion: meta.kernelFormatVersion,
      newKernelFormatVersion: resealedMeta.kernelFormatVersion,
    });
  }

  return proofs;
}

/**
 * Splits a legacy `config/server.jsonc` object into non-secret Boot fields (for operator
 * provisioning), `server.runtime` document, and retired `channels.discord` report (without values).
 */
export function splitLegacyServerConfig(rawServerConfig: Record<string, unknown>): {
  readonly extractedBoot: ExtractedBootFieldsSummary;
  readonly serverRuntime: Record<string, unknown>;
} {
  const retiredDiscordPresent = Boolean(
    rawServerConfig.channels &&
      typeof rawServerConfig.channels === 'object' &&
      'discord' in (rawServerConfig.channels as Record<string, unknown>)
  );

  const rawServer = (rawServerConfig.server ?? {}) as Record<string, unknown>;
  const rawNanohost = (rawServerConfig.nanohost ?? {}) as Record<string, unknown>;
  const rawVault = (rawServerConfig.vault ?? {}) as Record<string, unknown>;
  const rawPolicy = (rawServerConfig.policy ?? {}) as Record<string, unknown>;

  const extractedBoot: ExtractedBootFieldsSummary = {
    mode:
      rawServerConfig.mode === 'local' || rawServerConfig.mode === 'server'
        ? rawServerConfig.mode
        : undefined,
    serverBind: rawServer.bind as ExtractedBootFieldsSummary['serverBind'],
    vaultKeyFilePath:
      rawVault.encryptedFile && typeof rawVault.encryptedFile === 'object'
        ? ((rawVault.encryptedFile as Record<string, unknown>).keyFilePath as string | undefined)
        : undefined,
    nanohostPresent: Boolean(rawServerConfig.nanohost),
    retiredDiscordPresent,
  };

  const runtimeServer: Record<string, unknown> = {};
  if (rawServer.fileReserveBytes !== undefined)
    runtimeServer.fileReserveBytes = rawServer.fileReserveBytes;
  if (rawServer.cors !== undefined) runtimeServer.cors = rawServer.cors;
  if (rawServer.publicBaseUrl !== undefined) runtimeServer.publicBaseUrl = rawServer.publicBaseUrl;

  const runtimeNanohost: Record<string, unknown> = {};
  if (rawNanohost.maxSandboxes !== undefined)
    runtimeNanohost.maxSandboxes = rawNanohost.maxSandboxes;
  if (rawNanohost.maxActiveTurnsPerSandbox !== undefined) {
    runtimeNanohost.maxActiveTurnsPerSandbox = rawNanohost.maxActiveTurnsPerSandbox;
  }

  const serverRuntime: Record<string, unknown> = {
    schemaVersion: 1,
    ...(rawServerConfig.requiredFeatures !== undefined
      ? { requiredFeatures: rawServerConfig.requiredFeatures }
      : {}),
    ...(rawServerConfig.auth !== undefined ? { auth: rawServerConfig.auth } : {}),
    ...(Object.keys(runtimeServer).length > 0 ? { server: runtimeServer } : {}),
    ...(rawServerConfig.defaults !== undefined ? { defaults: rawServerConfig.defaults } : {}),
    ...(rawPolicy.workDataCapture !== undefined
      ? { workDataCapture: rawPolicy.workDataCapture }
      : {}),
    ...(rawServerConfig.security !== undefined ? { security: rawServerConfig.security } : {}),
    ...(rawServerConfig.appUpdate !== undefined ? { appUpdate: rawServerConfig.appUpdate } : {}),
    ...(Object.keys(runtimeNanohost).length > 0 ? { nanohost: runtimeNanohost } : {}),
    ...(rawServerConfig.knowledgeMounts !== undefined
      ? { knowledgeMounts: rawServerConfig.knowledgeMounts }
      : {}),
    ...(rawServerConfig.knowledgeMaintenance !== undefined
      ? { knowledgeMaintenance: rawServerConfig.knowledgeMaintenance }
      : {}),
  };

  return { extractedBoot, serverRuntime };
}

/** Converts a legacy Provider v1 file object to `ProviderConfigV2`, lifting `extensions.openkit`. */
export function convertLegacyProviderToV2(
  rawProvider: Record<string, unknown>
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
    const subscriptionProviderId = idOrVendor.includes('xai') ? 'xai' : 'openai-codex';
    credentialSource = {
      kind: 'subscription',
      subscriptionProviderId,
      accountSlotId: subAcc.accountSlotId,
    };
  } else if (localBackend?.backendId) {
    credentialSource = {
      kind: 'local-backend',
      backendId: localBackend.backendId,
    };
  } else if (typeof rawProvider.secretRef === 'string' && rawProvider.secretRef.length > 0) {
    credentialSource = {
      kind: 'vault-key',
      secretRef: rawProvider.secretRef,
    };
  } else {
    credentialSource = { kind: 'none' };
  }

  const kind = rawProvider.kind === 'gateway' ? 'llm-gateway' : rawProvider.kind;
  return ProviderConfigV2Schema.parse({
    schemaVersion: 2,
    id: rawProvider.id,
    kind,
    ...(rawProvider.category !== undefined ? { category: rawProvider.category } : {}),
    ...(rawProvider.vendor !== undefined ? { vendor: rawProvider.vendor } : {}),
    displayName: rawProvider.displayName,
    ...(rawProvider.baseUrl !== undefined ? { baseUrl: rawProvider.baseUrl } : {}),
    ...(rawProvider.defaultModel !== undefined ? { defaultModel: rawProvider.defaultModel } : {}),
    models: rawProvider.models,
    ...(rawProvider.modelMetadata !== undefined
      ? { modelMetadata: rawProvider.modelMetadata }
      : {}),
    credentialSource,
  });
}

/** Converts a legacy Agent v1 file object to `AgentConfigV2`, rejecting `runtime.command` (R1 #6). */
export function convertLegacyAgentToV2(rawAgent: Record<string, unknown>): Record<string, unknown> {
  const runtime = (rawAgent.runtime ?? {}) as Record<string, unknown>;
  if ('command' in runtime && runtime.command !== undefined) {
    throw new OperationError(
      'unsupported_legacy_agent_command',
      `Refusing conversion of Agent "${String(rawAgent.id ?? 'unknown')}": authored runtime.command is rejected (Worker shim is fixed).`,
      409
    );
  }
  return AgentConfigV2Schema.parse({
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
      image: runtime.image,
    },
    ...(rawAgent.sandbox !== undefined ? { sandbox: rawAgent.sandbox } : {}),
    ...(rawAgent.skills !== undefined ? { skills: rawAgent.skills } : {}),
    ...(rawAgent.mcp !== undefined ? { mcp: rawAgent.mcp } : {}),
    ...(rawAgent.workspace !== undefined ? { workspace: rawAgent.workspace } : {}),
  });
}

/**
 * Converts a legacy Workspace `data-sources.jsonc` object to `WorkspaceDataSourcesConfigV2`.
 * Preserves required nonempty `displayName` (including attached repositories) and lifts repository
 * designation into core (S2 §5.4 step 4, R1 #6).
 */
export function convertLegacyDataSourcesToV2(
  rawCatalog: Record<string, unknown>
): Record<string, unknown> {
  const rawSources = Array.isArray(rawCatalog.sources) ? rawCatalog.sources : [];
  const sources = rawSources.map((entry) => {
    const src = entry as Record<string, unknown>;
    const kind = String(src.kind);
    const displayName = typeof src.displayName === 'string' ? src.displayName.trim() : '';
    if (!displayName) {
      throw new OperationError(
        'missing_source_display_name',
        `Data source "${String(src.id ?? 'unknown')}" is missing required non-empty displayName.`,
        409
      );
    }
    const rawLoc = (src.locator ?? {}) as Record<string, unknown>;
    let locator: Record<string, unknown>;
    if (kind === 'git') {
      locator = {
        kind: 'git',
        url: rawLoc.url,
        commit: rawLoc.commit,
        ...(rawLoc.ref !== undefined ? { ref: rawLoc.ref } : {}),
      };
    } else if (kind === 'workspace-file' || kind === 'workspace-dir') {
      locator = { kind, relativePath: rawLoc.relativePath ?? rawLoc.path };
    } else if (kind === 'http-archive') {
      locator = {
        kind: 'http-archive',
        url: rawLoc.url,
        ...(rawLoc.digest ? { digest: rawLoc.digest } : {}),
      };
    } else if (kind === 'openkit-artifact') {
      locator = {
        kind: 'openkit-artifact',
        artifactId: rawLoc.artifactId,
        ...(rawLoc.version !== undefined ? { version: rawLoc.version } : {}),
      };
    } else {
      locator = {
        kind,
        bucketOrContainer: rawLoc.bucketOrContainer ?? rawLoc.bucket ?? 'default',
        ...(rawLoc.prefix !== undefined ? { prefix: rawLoc.prefix } : {}),
        ...(rawLoc.endpoint !== undefined ? { endpoint: rawLoc.endpoint } : {}),
        ...(rawLoc.region !== undefined ? { region: rawLoc.region } : {}),
      };
    }
    const rawExt = (src.extensions ?? {}) as Record<string, unknown>;
    const isRepo = Boolean(rawExt.repository) || Boolean(rawExt.workspaceRepository);
    const repoMeta = (rawExt.repository ?? rawExt.workspaceRepository) as
      | Record<string, unknown>
      | undefined;
    return {
      id: src.id,
      kind,
      displayName,
      locator,
      access: src.access,
      sensitivity: src.sensitivity,
      ...(src.vaultGrantRef !== undefined ? { vaultGrantRef: src.vaultGrantRef } : {}),
      allowedSlotKinds: src.allowedSlotKinds,
      status: src.status,
      ...(isRepo && kind === 'git'
        ? {
            repository: {
              role: repoMeta?.role === 'secondary' ? 'secondary' : 'primary',
              ...(typeof repoMeta?.defaultBranch === 'string'
                ? { defaultBranch: repoMeta.defaultBranch }
                : {}),
              worktreeMode: repoMeta?.worktreeMode === 'managed' ? 'managed' : 'public-readonly',
            },
          }
        : {}),
      requiredFeatures: Array.isArray(src.requiredFeatures) ? src.requiredFeatures : [],
    };
  });
  return WorkspaceDataSourcesConfigV2Schema.parse({
    schemaVersion: 2,
    ...(Array.isArray(rawCatalog.requiredFeatures) && rawCatalog.requiredFeatures.length > 0
      ? { requiredFeatures: rawCatalog.requiredFeatures }
      : {}),
    sources,
  });
}

/**
 * Runs the stopped one-time a1 Data Root conversion into private staging (`candidateRoot`) per
 * S2 §5.4 and R1 #1–#6.
 *
 * - Never writes `config/boot.jsonc` (operator provisions it on candidate; converter verifies it).
 * - Never mutates `sourceRoot` or `recoveryCopyRoot`.
 * - Converts Server (`C`), every Workspace (`W`), every User (`U`), Supply catalogs + operational
 *   candidates, subscriptions, Local AI, and every retained Light App snapshot pair + historical
 *   definitions before reporting readiness for atomic swap.
 */
export function convertA1DataRootInStaging(options: ConvertA1DataRootOptions): A1ConversionResult {
  const { deploymentId } = verifyFrozenA1Source({
    sourceRoot: options.sourceRoot,
    recoveryCopyRoot: options.recoveryCopyRoot,
    candidateRoot: options.candidateRoot,
  });

  const warnings: string[] = [];
  const convertedServerKinds: string[] = [];
  const convertedWorkspaceIds: string[] = [];
  const convertedUserIds: string[] = [];
  const resealedAppSnapshots: ResealedLightAppSnapshotProof[] = [];
  const retiredObsoleteFiles: string[] = [];

  mkdirSync(join(options.candidateRoot, 'server', 'db'), { recursive: true });
  mkdirSync(join(options.candidateRoot, 'config'), { recursive: true });
  copyFileSync(
    join(options.sourceRoot, 'server', 'layout.json'),
    join(options.candidateRoot, 'server', 'layout.json')
  );

  // Copy Core database into candidate if present (or create in staging for fixture tests).
  const srcCoreDb = coreDbPath(options.sourceRoot);
  const candCoreDb = coreDbPath(options.candidateRoot);
  if (existsSync(srcCoreDb) && !existsSync(candCoreDb)) {
    copyFileSync(srcCoreDb, candCoreDb);
  }

  // Step 2: Read frozen server.jsonc and split Boot vs server.runtime.
  let extractedBoot: ExtractedBootFieldsSummary = {
    nanohostPresent: false,
    retiredDiscordPresent: false,
  };
  let serverRuntimeDoc: Record<string, unknown> = { schemaVersion: 1 };
  const legacyServerConfigPath = join(options.sourceRoot, 'config', 'server.jsonc');
  if (existsSync(legacyServerConfigPath)) {
    const rawServer = readJsoncFileStrict(legacyServerConfigPath);
    const split = splitLegacyServerConfig(rawServer);
    extractedBoot = split.extractedBoot;
    serverRuntimeDoc = split.serverRuntime;
    if (extractedBoot.retiredDiscordPresent) {
      warnings.push(
        'Retired channels.discord detected in legacy server.jsonc and excluded from C configuration (preserved only in recovery originals).'
      );
    }
    retiredObsoleteFiles.push('config/server.jsonc');
  }

  // Verify operator-provisioned boot.jsonc on candidate if present (Core NEVER writes boot.jsonc!).
  if (existsSync(bootConfigPath(options.candidateRoot))) {
    loadBootConfig({
      dataRoot: options.candidateRoot,
      explicitMode: extractedBoot.mode ?? 'local',
      env: extractedBoot.mode === 'server' ? { BETTER_AUTH_SECRET: 'x'.repeat(32) } : {},
    });
  }

  // Step 4 & 6 (Server C): Commit server standing revisions and operational tables in ONE C transaction.
  options.sqlRunner.runInTransaction(candCoreDb, (tx) => {
    ensureConfigSpineSchema(tx, 'server');
    ensureSupplyCatalogSchema(tx, 'server');
    ensureProviderSubscriptionAccountsSchema(tx);

    // server.runtime/default (idempotent resume check!)
    const srKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'server.runtime' as const,
      instanceId: 'default',
    };
    if (!readConfigHeadIdInTx(tx, srKey)) {
      initializeConfigRevisionInTx(tx, serverRuntimeKindDescriptor, {
        key: srKey,
        origin: 'admitted-import',
        document: ServerRuntimeConfigV1Schema.parse(serverRuntimeDoc),
        auditEventId: options.conversionAuditEventId,
        publishedAt: options.convertedAt,
        targetGeneration: deploymentId,
        reason: 'One-time a1 conversion from config/server.jsonc',
      });
    }
    convertedServerKinds.push('server.runtime/default');

    // gateway/default
    const legacyGateway = join(options.sourceRoot, 'config', 'gateway.jsonc');
    if (existsSync(legacyGateway)) {
      const key = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'gateway' as const,
        instanceId: 'default',
      };
      if (!readConfigHeadIdInTx(tx, key)) {
        const raw = readJsoncFileStrict(legacyGateway);
        initializeConfigRevisionInTx(tx, gatewayKindDescriptor, {
          key,
          origin: 'admitted-import',
          document: GatewayConfigV1Schema.parse(raw),
          auditEventId: options.conversionAuditEventId,
          publishedAt: options.convertedAt,
          targetGeneration: deploymentId,
          reason: 'One-time a1 conversion from config/gateway.jsonc',
        });
      }
      convertedServerKinds.push('gateway/default');
      retiredObsoleteFiles.push('config/gateway.jsonc');
    }

    // model-presets/default
    const legacyPresets = join(options.sourceRoot, 'config', 'model-presets.jsonc');
    if (existsSync(legacyPresets)) {
      const key = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'model-presets' as const,
        instanceId: 'default',
      };
      if (!readConfigHeadIdInTx(tx, key)) {
        const raw = readJsoncFileStrict(legacyPresets);
        initializeConfigRevisionInTx(tx, modelPresetsKindDescriptor, {
          key,
          origin: 'admitted-import',
          document: ModelPresetsConfigV1Schema.parse(raw),
          auditEventId: options.conversionAuditEventId,
          publishedAt: options.convertedAt,
          targetGeneration: deploymentId,
          reason: 'One-time a1 conversion from config/model-presets.jsonc',
        });
      }
      convertedServerKinds.push('model-presets/default');
      retiredObsoleteFiles.push('config/model-presets.jsonc');
    }

    // model-catalog/default
    const legacyCatalog = join(options.sourceRoot, 'config', 'model-catalog.jsonc');
    if (existsSync(legacyCatalog)) {
      const key = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'model-catalog' as const,
        instanceId: 'default',
      };
      if (!readConfigHeadIdInTx(tx, key)) {
        const raw = readJsoncFileStrict(legacyCatalog);
        initializeConfigRevisionInTx(tx, modelCatalogKindDescriptor, {
          key,
          origin: 'admitted-import',
          document: ModelCatalogConfigV1Schema.parse(raw),
          auditEventId: options.conversionAuditEventId,
          publishedAt: options.convertedAt,
          targetGeneration: deploymentId,
          reason: 'One-time a1 conversion from config/model-catalog.jsonc',
        });
      }
      convertedServerKinds.push('model-catalog/default');
      retiredObsoleteFiles.push('config/model-catalog.jsonc');
    }

    // internal-roles/default
    const legacyRoles = join(options.sourceRoot, 'config', 'internal-role-profiles.jsonc');
    if (existsSync(legacyRoles)) {
      const key = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'internal-roles' as const,
        instanceId: 'default',
      };
      if (!readConfigHeadIdInTx(tx, key)) {
        const raw = readJsoncFileStrict(legacyRoles);
        initializeConfigRevisionInTx(tx, internalRolesKindDescriptor, {
          key,
          origin: 'admitted-import',
          document: InternalRolesConfigV1WriteSchema.parse(raw),
          auditEventId: options.conversionAuditEventId,
          publishedAt: options.convertedAt,
          targetGeneration: deploymentId,
          reason: 'One-time a1 conversion from config/internal-role-profiles.jsonc',
        });
      }
      convertedServerKinds.push('internal-roles/default');
      retiredObsoleteFiles.push('config/internal-role-profiles.jsonc');
    }

    // providers/*.provider.jsonc
    const providersDir = join(options.sourceRoot, 'config', 'providers');
    if (existsSync(providersDir)) {
      for (const file of readdirSync(providersDir)
        .filter((f) => f.endsWith('.provider.jsonc'))
        .sort()) {
        const raw = readJsoncFileStrict(join(providersDir, file));
        const converted = ProviderConfigV2Schema.parse(convertLegacyProviderToV2(raw));
        const key = {
          scopeKind: 'server' as const,
          ownerId: 'server',
          kind: 'provider' as const,
          instanceId: converted.id,
        };
        if (!readConfigHeadIdInTx(tx, key)) {
          initializeConfigRevisionInTx(tx, providerKindDescriptor, {
            key,
            origin: 'admitted-import',
            document: converted,
            auditEventId: options.conversionAuditEventId,
            publishedAt: options.convertedAt,
            targetGeneration: deploymentId,
            reason: `One-time a1 conversion from config/providers/${file}`,
          });
        }
        convertedServerKinds.push(`provider/${converted.id}`);
        retiredObsoleteFiles.push(`config/providers/${file}`);
      }
    }

    // agents/*.agent.jsonc (rejects authored runtime.command per R1 #6!)
    const agentsDir = join(options.sourceRoot, 'config', 'agents');
    if (existsSync(agentsDir)) {
      for (const file of readdirSync(agentsDir)
        .filter((f) => f.endsWith('.agent.jsonc'))
        .sort()) {
        const raw = readJsoncFileStrict(join(agentsDir, file));
        const converted = AgentConfigV2Schema.parse(convertLegacyAgentToV2(raw));
        const key = {
          scopeKind: 'server' as const,
          ownerId: 'server',
          kind: 'agent' as const,
          instanceId: converted.id,
        };
        if (!readConfigHeadIdInTx(tx, key)) {
          initializeConfigRevisionInTx(tx, agentKindDescriptor, {
            key,
            origin: 'admitted-import',
            document: converted,
            auditEventId: options.conversionAuditEventId,
            publishedAt: options.convertedAt,
            targetGeneration: deploymentId,
            reason: `One-time a1 conversion from config/agents/${file}`,
          });
        }
        convertedServerKinds.push(`agent/${converted.id}`);
        retiredObsoleteFiles.push(`config/agents/${file}`);
      }
    }

    // provider-subscriptions/<provider>/accounts/<slot>/account.json
    const subsRoot = join(options.sourceRoot, 'server', 'files', 'provider-subscriptions');
    if (existsSync(subsRoot)) {
      for (const providerId of readdirSync(subsRoot).sort()) {
        const accDir = join(subsRoot, providerId, 'accounts');
        if (!existsSync(accDir)) continue;
        for (const slotId of readdirSync(accDir).sort()) {
          const accFile = join(accDir, slotId, 'account.json');
          if (!existsSync(accFile)) continue;
          const raw = JSON.parse(readFileSync(accFile, 'utf8')) as Record<string, unknown>;
          upsertSubscriptionAccountObservationInTx(tx, {
            pair: {
              subscriptionProviderId: raw.subscriptionProviderId as 'openai-codex' | 'xai',
              accountSlotId: String(raw.accountSlotId),
            },
            nowIso: String(raw.updatedAt ?? options.convertedAt),
            status: raw.status as 'logged_out' | 'pending' | 'logged_in' | 'unavailable' | 'error',
            accountLabel: (raw.accountLabel as string | undefined) ?? null,
            planLabel: (raw.planLabel as string | undefined) ?? null,
            message: (raw.message as string | undefined) ?? null,
          });
          const instanceId = formatSubscriptionInstanceId(
            raw.subscriptionProviderId as 'openai-codex' | 'xai',
            String(raw.accountSlotId)
          );
          const subKey = {
            scopeKind: 'server' as const,
            ownerId: 'server',
            kind: 'subscription' as const,
            instanceId,
          };
          if (!readConfigHeadIdInTx(tx, subKey)) {
            initializeConfigRevisionInTx(tx, subscriptionKindDescriptor, {
              key: subKey,
              origin: 'admitted-import',
              document: {
                schemaVersion: 1,
                subscriptionProviderId: raw.subscriptionProviderId as 'openai-codex' | 'xai',
                accountSlotId: String(raw.accountSlotId),
                ...(raw.displayName !== undefined ? { displayName: String(raw.displayName) } : {}),
                ...(raw.codexAutoUseWeeklyReset !== undefined
                  ? { codexAutoUseWeeklyReset: Boolean(raw.codexAutoUseWeeklyReset) }
                  : {}),
                ...(raw.codexAutoUseExpiringReset !== undefined
                  ? { codexAutoUseExpiringReset: Boolean(raw.codexAutoUseExpiringReset) }
                  : {}),
                ...(raw.codexUseCredits !== undefined
                  ? { codexUseCredits: Boolean(raw.codexUseCredits) }
                  : {}),
              },
              auditEventId: options.conversionAuditEventId,
              publishedAt: options.convertedAt,
              targetGeneration: deploymentId,
              reason: 'One-time a1 conversion from account.json',
            });
          }
          convertedServerKinds.push(`subscription/${instanceId}`);
          retiredObsoleteFiles.push(
            `server/files/provider-subscriptions/${providerId}/accounts/${slotId}/account.json`
          );
        }
      }
    }

    // local-ai/state.json
    const localAiFile = join(options.sourceRoot, 'server', 'files', 'local-ai', 'state.json');
    if (existsSync(localAiFile)) {
      const raw = JSON.parse(readFileSync(localAiFile, 'utf8')) as {
        backends?: Record<
          string,
          { enabled: boolean; selectedModelId: string; threads: number; licenseAcceptedAt: string }
        >;
      };
      for (const [backendId, state] of Object.entries(raw.backends ?? {})) {
        const key = {
          scopeKind: 'server' as const,
          ownerId: 'server',
          kind: 'local-ai' as const,
          instanceId: backendId,
        };
        if (!readConfigHeadIdInTx(tx, key)) {
          initializeConfigRevisionInTx(tx, localAiKindDescriptor, {
            key,
            origin: 'admitted-import',
            document: LocalAiBackendConfigV1Schema.parse({
              schemaVersion: 1,
              backendId,
              enabled: state.enabled,
              selectedModelId: state.selectedModelId,
              threads: state.threads,
              licenseAcceptance: {
                acceptedAt: state.licenseAcceptedAt,
                modelId: state.selectedModelId,
              },
            }),
            auditEventId: options.conversionAuditEventId,
            publishedAt: options.convertedAt,
            targetGeneration: deploymentId,
            reason: 'One-time a1 conversion from local-ai/state.json',
          });
        }
        convertedServerKinds.push(`local-ai/${backendId}`);
      }
      retiredObsoleteFiles.push('server/files/local-ai/state.json');
    }
  });

  // Step 4 & 6 (Workspaces W + Light App Snapshots A):
  const workspacesDir = join(options.sourceRoot, 'workspaces');
  if (existsSync(workspacesDir)) {
    for (const workspaceId of readdirSync(workspacesDir)
      .filter((id) => id.startsWith('ws_'))
      .sort()) {
      const srcWsDir = join(workspacesDir, workspaceId);
      if (!statSync(srcWsDir).isDirectory()) continue;
      const candWsDir = join(options.candidateRoot, 'workspaces', workspaceId);
      mkdirSync(join(candWsDir, 'db'), { recursive: true });

      const srcWsDb = options.sqlRunner.resolveWorkspaceDbPath(options.sourceRoot, workspaceId);
      const candWsDb = options.sqlRunner.resolveWorkspaceDbPath(options.candidateRoot, workspaceId);
      if (existsSync(srcWsDb) && !existsSync(candWsDb)) {
        copyFileSync(srcWsDb, candWsDb);
      }

      options.sqlRunner.runInTransaction(candWsDb, (tx) => {
        ensureConfigSpineSchema(tx, 'workspace');
        ensureSupplyCatalogSchema(tx, 'workspace');

        // W/config/workspace.jsonc -> workspace.settings/default
        const legacyWsConfig = join(srcWsDir, 'config', 'workspace.jsonc');
        if (existsSync(legacyWsConfig)) {
          const raw = readJsoncFileStrict(legacyWsConfig);
          const wsObj = (raw.workspace ?? {}) as Record<string, unknown>;
          const wsPolicy = (wsObj.policy ?? {}) as Record<string, unknown>;
          const settingsDoc = WorkspaceSettingsConfigV2Schema.parse({
            schemaVersion: 2,
            ...(wsObj.channels === 'off' ? { channels: 'off' } : {}),
            ...(wsObj.defaultAgentId !== undefined ? { defaultAgentId: wsObj.defaultAgentId } : {}),
            ...(wsPolicy.workDataCapture !== undefined
              ? { workDataCapture: wsPolicy.workDataCapture }
              : {}),
            ...(wsObj.knowledgeMounts !== undefined
              ? { knowledgeMounts: wsObj.knowledgeMounts }
              : {}),
            ...(wsObj.knowledgeMaintenance !== undefined
              ? { knowledgeMaintenance: wsObj.knowledgeMaintenance }
              : {}),
            agents: Array.isArray(wsObj.agents) ? wsObj.agents : [],
            internalRoles: Array.isArray(wsObj.internalRoles) ? wsObj.internalRoles : [],
            ...(wsObj.assistant !== undefined ? { assistant: wsObj.assistant } : {}),
            roots: Array.isArray(wsObj.roots) ? wsObj.roots : [],
          });
          const key = {
            scopeKind: 'workspace' as const,
            ownerId: workspaceId,
            kind: 'workspace.settings' as const,
            instanceId: 'default',
          };
          if (!readConfigHeadIdInTx(tx, key)) {
            initializeConfigRevisionInTx(tx, workspaceSettingsKindDescriptor, {
              key,
              origin: 'admitted-import',
              document: settingsDoc,
              auditEventId: options.conversionAuditEventId,
              publishedAt: options.convertedAt,
              targetGeneration: deploymentId,
              reason: 'One-time a1 conversion from workspace.jsonc',
            });
          }
          retiredObsoleteFiles.push(`workspaces/${workspaceId}/config/workspace.jsonc`);
        }

        // W/config/data-sources.jsonc -> workspace.data-sources/default (preserves displayName!)
        const legacySources = join(srcWsDir, 'config', 'data-sources.jsonc');
        if (existsSync(legacySources)) {
          const raw = readJsoncFileStrict(legacySources);
          const converted = WorkspaceDataSourcesConfigV2Schema.parse(
            convertLegacyDataSourcesToV2(raw)
          );
          const key = {
            scopeKind: 'workspace' as const,
            ownerId: workspaceId,
            kind: 'workspace.data-sources' as const,
            instanceId: 'default',
          };
          if (!readConfigHeadIdInTx(tx, key)) {
            initializeConfigRevisionInTx(tx, workspaceDataSourcesKindDescriptor, {
              key,
              origin: 'admitted-import',
              document: converted,
              auditEventId: options.conversionAuditEventId,
              publishedAt: options.convertedAt,
              targetGeneration: deploymentId,
              reason: 'One-time a1 conversion from data-sources.jsonc',
            });
          }
          retiredObsoleteFiles.push(`workspaces/${workspaceId}/config/data-sources.jsonc`);
        }

        // W/catalog/catalog.json -> supply.catalog/default + operational skill_candidates
        const legacySupply = join(srcWsDir, 'catalog', 'catalog.json');
        if (existsSync(legacySupply)) {
          const raw = JSON.parse(readFileSync(legacySupply, 'utf8')) as Record<string, unknown>;
          const rawSkills = (raw.skills ?? {}) as Record<string, unknown>;
          const rawSkillVersions = Array.isArray(rawSkills.versions) ? rawSkills.versions : [];
          const strippedSkillVersions = rawSkillVersions.map((v) => {
            const { contentState: _cs, ...rest } = v as Record<string, unknown>;
            return rest;
          });
          const supplyDoc = SupplyCatalogConfigV2Schema.parse({
            schemaVersion: 2,
            scope: 'workspace',
            skills: {
              entries: Array.isArray(rawSkills.entries) ? rawSkills.entries : [],
              versions: strippedSkillVersions,
              pins: Array.isArray(rawSkills.pins) ? rawSkills.pins : [],
            },
            mcp: raw.mcp ?? { entries: [], versions: [], bindings: [], disabledServerIds: [] },
            plugins: raw.plugins ?? { entries: [], versions: [], installations: [] },
            connectors: raw.connectors ?? { entries: [], versions: [] },
            lightApps: raw.lightApps ?? { entries: [], versions: [], pins: [] },
          });
          const key = {
            scopeKind: 'workspace' as const,
            ownerId: workspaceId,
            kind: 'supply.catalog' as const,
            instanceId: 'default',
          };
          if (!readConfigHeadIdInTx(tx, key)) {
            initializeConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
              key,
              origin: 'admitted-import',
              document: supplyDoc,
              auditEventId: options.conversionAuditEventId,
              publishedAt: options.convertedAt,
              targetGeneration: deploymentId,
              reason: 'One-time a1 conversion from catalog.json',
            });
          }
          // Convert operational Skill candidates with submitter & disposition outside standing revisions.
          const rawCandidates = Array.isArray(rawSkills.candidates) ? rawSkills.candidates : [];
          for (const c of rawCandidates as Array<Record<string, unknown>>) {
            const existing = tx.get(`SELECT 1 FROM skill_candidates WHERE id = ?`, c.id);
            if (!existing) {
              proposeSkillCandidateInTx(tx, {
                id: String(c.id),
                entryId: String(c.entryId),
                producer: c.producer as {
                  kind: 'user' | 'agent' | 'system' | 'integration';
                  id: string;
                },
                submitter:
                  (c.submitter as {
                    kind: 'user' | 'agent' | 'system' | 'integration';
                    id: string;
                  } | null) ?? null,
                summary: String(c.summary),
                createdAt: String(c.createdAt),
                baseDigest: (c.baseDigest as string | null) ?? null,
                candidateDigest: String(c.candidateDigest),
                evidenceRefs: Array.isArray(c.evidenceRefs) ? (c.evidenceRefs as string[]) : [],
              });
            }
          }
          retiredObsoleteFiles.push(`workspaces/${workspaceId}/catalog/catalog.json`);
        }
      });

      // Inner Light App snapshots (R1 #4): verify seals & historical definitions, reseal under same ID!
      const lightAppsDir = join(srcWsDir, 'light-apps');
      if (existsSync(lightAppsDir)) {
        for (const appId of readdirSync(lightAppsDir).sort()) {
          const srcAppDir = join(lightAppsDir, appId);
          if (!statSync(srcAppDir).isDirectory()) continue;
          const proofs = convertAndResealLightAppSnapshots({
            workspaceId,
            appId,
            sourceAppDir: srcAppDir,
            candidateAppDir: join(candWsDir, 'light-apps', appId),
            recoveryOriginalsAppDir: join(
              options.recoveryCopyRoot,
              'workspaces',
              workspaceId,
              'light-apps',
              appId
            ),
            targetKernelFormatVersion: options.targetAppKernelFormatVersion ?? 2,
            publishPreChangeAppSnapshot: options.publishPreChangeAppSnapshot,
            convertLightAppSqlite: options.convertLightAppSqlite,
            verifyConvertedSnapshotRollback: options.verifyConvertedSnapshotRollback,
          });
          resealedAppSnapshots.push(...proofs);
        }
      }

      convertedWorkspaceIds.push(workspaceId);
    }
  }

  // Step 4 & 6 (Users U):
  const usersDir = join(options.sourceRoot, 'users');
  if (existsSync(usersDir)) {
    for (const userId of readdirSync(usersDir)
      .filter((id) => id.startsWith('usr_'))
      .sort()) {
      const srcUserDir = join(usersDir, userId);
      if (!statSync(srcUserDir).isDirectory()) continue;
      const candUserDir = join(options.candidateRoot, 'users', userId);
      mkdirSync(join(candUserDir, 'db'), { recursive: true });
      const srcUserDb = userDbPath(options.sourceRoot, userId);
      const candUserDb = userDbPath(options.candidateRoot, userId);
      if (existsSync(srcUserDb) && !existsSync(candUserDb)) {
        copyFileSync(srcUserDb, candUserDb);
      }
      options.sqlRunner.runInTransaction(candUserDb, (tx) => {
        ensureConfigSpineSchema(tx, 'user');
        const legacyUserConfig = join(srcUserDir, 'config', 'user.jsonc');
        if (existsSync(legacyUserConfig)) {
          const raw = readJsoncFileStrict(legacyUserConfig);
          const { defaultKnowledgeBaseId: _droppedKb, ...rest } = raw;
          const key = {
            scopeKind: 'user' as const,
            ownerId: userId,
            kind: 'user.preferences' as const,
            instanceId: 'default',
          };
          if (!readConfigHeadIdInTx(tx, key)) {
            initializeConfigRevisionInTx(tx, userPreferencesKindDescriptor, {
              key,
              origin: 'admitted-import',
              document: UserPreferencesConfigV1Schema.parse(rest),
              auditEventId: options.conversionAuditEventId,
              publishedAt: options.convertedAt,
              targetGeneration: deploymentId,
              reason: 'One-time a1 conversion from user.jsonc',
            });
          }
          retiredObsoleteFiles.push(`users/${userId}/config/user.jsonc`);
        }
      });
      convertedUserIds.push(userId);
    }
  }

  return {
    deploymentId,
    extractedBoot,
    convertedServerKinds,
    convertedWorkspaceIds,
    convertedUserIds,
    resealedAppSnapshots,
    retiredObsoleteFiles,
    warnings,
  };
}
