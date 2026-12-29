import { isDeepStrictEqual } from 'node:util';
import type { ConfigProviderKeyBinding, ConfigReadSet } from '@openkit/app-api-schemas';
import {
  type AgentConfigV2,
  CONFIG_KIND_METADATA,
  ConfigBundleManifestV1Schema,
  ConfigBundleTargetBindingsSchema,
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigKindId,
  ConfigKindIdSchema,
  type ConfigScopeKind,
  ConfigScopeKindSchema,
  formatSubscriptionInstanceId,
  type GatewayConfigV1,
  isGatewayLogicalRouteMember,
  type ProviderConfigV2,
  type ServerRuntimeConfigV1,
  type WorkspaceSettingsConfigV2,
} from '@openkit/config-schema';
import { type ActorRef, RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import {
  applyConfigBundleInTx,
  type ConfigBundleApplyResult,
  type ConfigBundleMemberResult,
  type ConfigBundlePreparedCheckMember,
  type ExportedConfigBundle,
  exportConfigBundleInTx,
  rebindTargetCredentials,
} from '../config/config-bundle.js';
import {
  type AnyConfigKindDescriptor,
  agentKindDescriptor,
  findGatewayMembersReferencingProvider,
  gatewayKindDescriptor,
  localAiKindDescriptor,
  providerKindDescriptor,
  serverRuntimeKindDescriptor,
  subscriptionKindDescriptor,
} from '../config/config-kind-descriptors.js';
import { ALL_S2_CONFIG_KIND_DESCRIPTORS } from '../config/config-kind-registry.js';
import {
  type ConfigExtensionWarning,
  type ConfigFieldHorizon,
  type ConfigKindDescriptor,
  type ConfigSqlHandle,
  type ConfigStoredRevision,
  parseStrictConfigJsonc,
} from '../config/config-spine-contract.js';
import {
  listConfigHeadsInTx,
  listConfigRevisionsInTx,
  publishConfigRevisionInTx,
  type RawRevisionRow,
  readConfigHeadInTx,
  readConfigRevisionInTx,
  readTurnConfigRefsInTx,
  recordTurnConfigRefsInTx,
} from '../config/config-spine-sql.js';
import { OperationError } from '../operation-error-core.js';
import {
  authorizeConfigPublicationInTx,
  authorizeInitialBrowserOriginOperatorInTx,
  authorizeWorkerMaintenancePublicationInTx,
  type ConfigPublicationGrant,
  type ConfigPublicationMember,
  INITIAL_BROWSER_ORIGIN_DECISION_ACTION,
  INITIAL_BROWSER_ORIGIN_DECISION_REASON,
  INITIAL_BROWSER_ORIGIN_KEY,
  INITIAL_BROWSER_ORIGIN_OPERATOR_ACTOR,
  parseInitialBrowserOrigin,
  workerMaintenancePublicationActor,
} from '../policy/config-publication-authority.js';
import { StoragePolicyActorSchema } from '../policy/policy-storage.js';
import {
  ANSWERS_NO_RECORD,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  defineOwnerStorageOperations,
  type EarlierRequest,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageScope,
  type StorageWriteContext,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import { readRevisionGenerationContextInTx } from '../storage/installation-audit.js';
import { parseStorageCaller, type StorageCaller } from '../storage/storage-caller.js';
import {
  readWorkspaceIdentityInTx,
  type WorkspaceIdentityFromStorage,
} from '../storage/workspace-identity-read.js';
import { StoredMaterialSchema, type VaultReferenceRecord } from '../vault/vault-native-codecs.js';
import {
  inspectServerProviderKeyBindingInTx,
  provisionServerProviderKeyInTx,
  withdrawServerProviderKeyInTx,
} from '../vault/vault-storage.js';

const CONFIG_KIND_DESCRIPTORS = ALL_S2_CONFIG_KIND_DESCRIPTORS;

const ActorRefPayloadSchema = z
  .object({
    kind: z.enum(['user', 'agent', 'system', 'integration', 'automation']),
    id: z.string().min(1),
    responsibleUserId: z.string().nullable().optional(),
  })
  .strict();

const SERVER_PROVIDER_KEY_SECRET_REF_RE = /^vault:\/\/[A-Za-z0-9_-]{1,128}$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** Worker-safe runtime validator matching `@openkit/app-api-schemas` `ConfigReadSetSchema`. */
const ConfigReadSetDependencyPayloadSchema = z
  .object({
    kind: z.string().min(1),
    target: z.string().min(1),
    status: z.enum([
      'resolved',
      'retained-unavailable',
      'dependent-unavailable',
      'initial-provision',
    ]),
    revisionId: z.string().regex(SHA256_DIGEST_RE).nullable().optional(),
    digest: z.string().regex(SHA256_DIGEST_RE).nullable().optional(),
    detail: z.string().min(1).optional(),
  })
  .strict();

/** Worker-safe runtime validator matching `@openkit/app-api-schemas` `ConfigReadSetSchema`. */
const ConfigReadSetPayloadSchema = z
  .object({
    expectedRevision: z.string().regex(SHA256_DIGEST_RE),
    targetGeneration: z.string().regex(SHA256_DIGEST_RE),
    dependencies: z.array(ConfigReadSetDependencyPayloadSchema),
  })
  .strict();

/** Worker-safe runtime validator matching `@openkit/app-api-schemas` `ConfigProviderKeyBindingSchema`. */
const ServerProviderKeyBindingPayloadSchema = z.discriminatedUnion('state', [
  z
    .object({
      secretRef: z.string().regex(SERVER_PROVIDER_KEY_SECRET_REF_RE),
      state: z.literal('active'),
      materialVersion: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      secretRef: z.string().regex(SERVER_PROVIDER_KEY_SECRET_REF_RE),
      state: z.literal('revoked'),
    })
    .strict(),
  z
    .object({
      secretRef: z.string().regex(SERVER_PROVIDER_KEY_SECRET_REF_RE),
      state: z.literal('absent'),
    })
    .strict(),
]);

function wrapReadTx(tx: StorageReadTx): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: () => {
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'Entry',
        check: 'config-readonly-tx',
        stage: 'execute',
      });
    },
  };
}

function wrapWriteTx(tx: StorageWriteTx): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: (sql: string, ...params: unknown[]) => ({
      changes: tx.run(sql, ...params).changes,
    }),
  };
}

function hasConfigTables(tx: StorageReadTx): boolean {
  return (
    tx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'config_heads'`
    )?.ok === 1 &&
    tx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'config_revisions'`
    )?.ok === 1
  );
}

function requireConfigTablesInWriteTx(tx: StorageReadTx): void {
  if (!hasConfigTables(tx)) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Entry',
      check: 'config-tables-missing',
      stage: 'validate',
    });
  }
}

function requireDescriptor(kind: ConfigKindId): AnyConfigKindDescriptor {
  const descriptor = CONFIG_KIND_DESCRIPTORS.get(kind);
  if (!descriptor) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Entry',
      check: 'config-kind-unsupported',
      stage: 'validate',
    });
  }
  return descriptor;
}

function rethrowAsStorageRefusal(error: unknown, check: string): never {
  if (error instanceof StorageOperationRefusalError) throw error;
  if (error instanceof OperationError) {
    if (error.code === 'recovery_required') {
      throw new StorageOperationRefusalError(
        'recovery_required',
        { owner: 'Entry', check, stage: 'execute' },
        { cause: error }
      );
    }
    if (error.code === 'idempotency_key_conflict') {
      throw new StorageOperationRefusalError(
        'idempotency_key_conflict',
        { owner: 'Entry', check, stage: 'execute' },
        { cause: error }
      );
    }
    if (error.status === 403 || error.code === 'forbidden') {
      throw new StorageOperationRefusalError(
        'forbidden',
        { owner: 'Entry', check, stage: 'authorize' },
        { cause: error }
      );
    }
    if (error.status === 404 || error.code === 'not_found') {
      throw new StorageOperationRefusalError(
        'not_found',
        { owner: 'Entry', check, stage: 'execute' },
        { cause: error }
      );
    }
    if (error.status === 409) {
      throw new StorageOperationRefusalError(
        'conflict',
        { owner: 'Entry', check, stage: 'execute' },
        { cause: error }
      );
    }
    if (error.status === 400) {
      throw new StorageOperationRefusalError(
        'invalid_request',
        { owner: 'Entry', check, stage: 'validate' },
        { cause: error }
      );
    }
  }
  throw error;
}

const ReadPayloadSchema = z
  .object({
    key: ConfigEntityKeySchema,
    revisionId: z.string().min(1).optional(),
  })
  .strict();

const ListHeadsPayloadSchema = z
  .object({
    scopeKind: ConfigScopeKindSchema,
    ownerId: z.string().min(1),
    kind: ConfigKindIdSchema.optional(),
    includeRemoved: z.boolean().default(false),
  })
  .strict();

const ListRevisionsPayloadSchema = z
  .object({
    key: ConfigEntityKeySchema,
    afterPublishedAt: z.string().min(1).optional(),
    afterRevisionId: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

const ExportPayloadSchema = z
  .object({
    key: ConfigEntityKeySchema,
    revisionId: z.string().min(1).optional(),
  })
  .strict();

const ValidatePayloadSchema = z
  .object({
    key: ConfigEntityKeySchema,
    expectedRevisionId: z.string().min(1).nullable(),
    text: z.string().nullable(),
    remove: z.boolean().default(false),
    allowChannelRefusalRemoval: z.boolean().default(true),
  })
  .strict();

const ReadGenerationPayloadSchema = z
  .object({
    scopeKind: ConfigScopeKindSchema,
    ownerId: z.string().min(1),
  })
  .strict();

const ExpectedWorkerStorageBindingSchema = z
  .object({
    storageRef: z.string().min(1),
    expectedRevision: z.number().int().min(0),
  })
  .strict();

const ApplyPayloadRawSchema = z
  .object({
    actor: StoragePolicyActorSchema,
    actorRef: ActorRefPayloadSchema,
    caller: z.unknown(),
    serverMode: z.boolean(),
    requestId: RequestIdSchema,
    key: ConfigEntityKeySchema,
    expectedRevisionId: z.string().min(1).nullable(),
    text: z.string().nullable(),
    remove: z.boolean().default(false),
    reason: z.string().trim().min(1),
    targetGeneration: z.string().min(1),
    rollbackSourceRevisionId: z.string().min(1).nullable().optional(),
    approvedCandidateId: z.string().min(1).nullable().optional(),
    expectedWorkerStorage: z.array(ExpectedWorkerStorageBindingSchema).optional(),
    expectedProviderKey: ServerProviderKeyBindingPayloadSchema.optional(),
    expectedReadSet: ConfigReadSetPayloadSchema.optional(),
    initialProviderKeyRequested: z.boolean().optional(),
    initialProviderKey: z
      .object({
        secretRef: z.string().regex(SERVER_PROVIDER_KEY_SECRET_REF_RE),
        sealed: StoredMaterialSchema,
      })
      .strict()
      .optional(),
  })
  .strict();

const BundleExportPayloadSchema = z
  .object({
    scopeKind: ConfigScopeKindSchema,
    ownerId: z.string().min(1),
    keys: z
      .array(z.object({ kind: ConfigKindIdSchema, instanceId: z.string().min(1) }).strict())
      .optional(),
  })
  .strict();

const BundleDryRunPayloadSchema = z
  .object({
    scopeKind: ConfigScopeKindSchema,
    ownerId: z.string().min(1),
    targetGeneration: z.string().min(1),
    expectedRevisions: z.record(z.string().min(1), z.string().min(1).nullable()),
    manifest: z.unknown(),
    files: z.record(z.string().min(1), z.string()),
    bindings: z
      .object({
        credentials: z.record(z.string().min(1), z.string().min(1)).optional(),
        principals: z.record(z.string().min(1), z.string().min(1)).optional(),
        resources: z.record(z.string().min(1), z.string().min(1)).optional(),
      })
      .optional(),
    proposer: ActorRefPayloadSchema,
    reason: z.string().trim().min(1),
    requestId: RequestIdSchema,
  })
  .strict();

const BundleApplyPayloadRawSchema = z
  .object({
    actor: StoragePolicyActorSchema,
    actorRef: ActorRefPayloadSchema,
    caller: z.unknown(),
    serverMode: z.boolean(),
    scopeKind: ConfigScopeKindSchema,
    ownerId: z.string().min(1),
    targetGeneration: z.string().min(1),
    expectedRevisions: z.record(z.string().min(1), z.string().min(1).nullable()),
    manifest: z.unknown(),
    files: z.record(z.string().min(1), z.string()),
    bindings: z
      .object({
        credentials: z.record(z.string().min(1), z.string().min(1)).optional(),
        principals: z.record(z.string().min(1), z.string().min(1)).optional(),
        resources: z.record(z.string().min(1), z.string().min(1)).optional(),
      })
      .optional(),
    reason: z.string().trim().min(1),
    requestId: RequestIdSchema,
  })
  .strict();

function bindScopeDbKey(scopeKind: ConfigScopeKind, ownerId: string): string {
  if (scopeKind === 'server') return 'core';
  if (scopeKind === 'user') return `user:${ownerId}`;
  return `workspace:${ownerId}`;
}

const RecordTurnRefsPayloadSchema = z
  .object({
    workspaceId: z.string().min(1),
    turnId: z.string().min(1),
    refs: z.array(
      z
        .object({
          key: ConfigEntityKeySchema,
          revisionId: z.string().min(1),
          documentDigest: z.string().min(1),
        })
        .strict()
    ),
  })
  .strict();

const ReadTurnRefsPayloadSchema = z
  .object({
    workspaceId: z.string().min(1),
    turnId: z.string().min(1),
  })
  .strict();

const ReadWorkspaceIdentityPayloadSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
  })
  .strict();

export interface ConfigReadHeadResult {
  readonly currentRevisionId: string | null;
  readonly selected: ConfigStoredRevision<unknown> | null;
}

export interface ConfigReadHeadWithGenerationResult extends ConfigReadHeadResult {
  readonly targetGeneration: string;
  readonly providerKeyBinding?: ConfigProviderKeyBinding | undefined;
  readonly readSet?: ConfigReadSet | undefined;
}

export interface ConfigListHeadsWithGenerationResult {
  readonly targetGeneration: string;
  readonly items: readonly RawRevisionRow[];
}

export interface ConfigListRevisionsResult {
  readonly currentRevisionId: string | null;
  readonly items: readonly ConfigStoredRevision<unknown>[];
  readonly more: boolean;
}

export interface ConfigExportTextResult {
  readonly currentRevisionId: string | null;
  readonly revisionId: string;
  readonly documentDigest: string;
  readonly documentVersion: number;
  readonly text: string;
}

export interface ConfigValidateTextResult {
  readonly valid: boolean;
  readonly key: ConfigEntityKey;
  readonly targetGeneration: string;
  readonly documentDigest: string | null;
  readonly warnings: readonly ConfigExtensionWarning[];
  readonly horizons: readonly ConfigFieldHorizon[];
  readonly unavailableDependents: readonly string[];
  readonly widening: boolean;
  readonly nonLockoutOk: boolean;
  readonly errors: readonly string[];
  readonly currentReadSet?: ConfigReadSet | undefined;
  readonly readSet?: ConfigReadSet | undefined;
}

export interface ConfigGenerationContextResult {
  readonly targetGeneration: string;
}

export interface ConfigApplyTextResult {
  readonly revision: ConfigStoredRevision<unknown>;
  readonly horizons: readonly ConfigFieldHorizon[];
  readonly warnings: readonly ConfigExtensionWarning[];
  readonly withdrawnProviderKeyReferenceId?: string | null | undefined;
  readonly provisionedProviderKeyReference?: VaultReferenceRecord | undefined;
}

export interface InitialBrowserOriginApplyResult extends ConfigApplyTextResult {
  readonly previousOrigin: string | null;
}

type ReadPayload = z.infer<typeof ReadPayloadSchema>;
type ListHeadsPayload = z.infer<typeof ListHeadsPayloadSchema>;
type ListRevisionsPayload = z.infer<typeof ListRevisionsPayloadSchema>;
type ExportPayload = z.infer<typeof ExportPayloadSchema>;
type ValidatePayload = z.infer<typeof ValidatePayloadSchema>;
type ReadGenerationPayload = z.infer<typeof ReadGenerationPayloadSchema>;
type BundleExportPayload = z.infer<typeof BundleExportPayloadSchema>;
type BundleDryRunPayload = z.infer<typeof BundleDryRunPayloadSchema>;
type RecordTurnRefsPayload = z.infer<typeof RecordTurnRefsPayloadSchema>;
type ReadTurnRefsPayload = z.infer<typeof ReadTurnRefsPayloadSchema>;
type ReadWorkspaceIdentityPayload = z.infer<typeof ReadWorkspaceIdentityPayloadSchema>;

type ApplyPayload = Omit<z.infer<typeof ApplyPayloadRawSchema>, 'caller'> & {
  readonly caller: StorageCaller;
};

type OrderedSingleApplyInput = Omit<ApplyPayload, 'actor' | 'caller' | 'serverMode'>;

const WorkerMaintenanceGrantPayloadSchema = z
  .object({
    statementId: z.string().min(1),
    statementDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    responsibleUserId: z.string().min(1),
  })
  .strict();

const ApplyWorkerMaintenanceAgentPayloadSchema = z
  .object({
    requestId: RequestIdSchema,
    agentId: z.string().min(1),
    expectedRevisionId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    targetGeneration: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    targetImageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    text: z.string().min(1),
    reason: z.string().trim().min(1),
    grant: WorkerMaintenanceGrantPayloadSchema,
  })
  .strict();

type ApplyWorkerMaintenanceAgentPayload = z.infer<typeof ApplyWorkerMaintenanceAgentPayloadSchema>;

function workerMaintenanceToOrderedInput(
  input: ApplyWorkerMaintenanceAgentPayload
): OrderedSingleApplyInput {
  return {
    actorRef: workerMaintenancePublicationActor(input.grant.responsibleUserId),
    requestId: input.requestId,
    key: {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: input.agentId,
    },
    expectedRevisionId: input.expectedRevisionId,
    text: input.text,
    remove: false,
    reason: input.reason,
    targetGeneration: input.targetGeneration,
    rollbackSourceRevisionId: null,
    approvedCandidateId: null,
  };
}

const INITIAL_BROWSER_ORIGIN_REASON =
  'Host operator configured initial server.publicBaseUrl before administrator bootstrap.';

const ApplyInitialBrowserOriginPayloadSchema = z
  .object({
    requestId: RequestIdSchema,
    origin: z.string().min(1),
    expectedRevisionId: z.string().min(1).optional(),
    targetGeneration: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
  })
  .strict();

type ApplyInitialBrowserOriginPayload = z.infer<typeof ApplyInitialBrowserOriginPayloadSchema>;

function initialBrowserOriginRequestKey(requestId: string): string {
  return `config.apply:${INITIAL_BROWSER_ORIGIN_KEY.scopeKind}:${INITIAL_BROWSER_ORIGIN_KEY.ownerId}:${requestId}`;
}

function canonicalInitialBrowserOriginSemanticInput(input: ApplyInitialBrowserOriginPayload) {
  return {
    operation: 'config.apply.initial-browser-origin' as const,
    actor: INITIAL_BROWSER_ORIGIN_OPERATOR_ACTOR,
    key: INITIAL_BROWSER_ORIGIN_KEY,
    origin: input.origin,
    ...(input.expectedRevisionId !== undefined
      ? { expectedRevisionId: input.expectedRevisionId }
      : {}),
    ...(input.targetGeneration !== undefined ? { targetGeneration: input.targetGeneration } : {}),
    ...(input.text !== undefined ? { text: input.text } : {}),
  };
}

function initialBrowserOriginCommandInputHash(input: ApplyInitialBrowserOriginPayload): string {
  return policyDigest([
    'openkit.config-apply.initial-browser-origin.v1',
    canonicalInitialBrowserOriginSemanticInput(input),
  ]);
}

function initialBrowserOriginPlaceholderOrderedInput(
  input: ApplyInitialBrowserOriginPayload
): OrderedSingleApplyInput {
  return {
    actorRef: INITIAL_BROWSER_ORIGIN_OPERATOR_ACTOR,
    requestId: input.requestId,
    key: INITIAL_BROWSER_ORIGIN_KEY,
    expectedRevisionId: input.expectedRevisionId ?? null,
    text: input.text ?? null,
    remove: false,
    reason: INITIAL_BROWSER_ORIGIN_REASON,
    targetGeneration: input.targetGeneration ?? '',
    rollbackSourceRevisionId: null,
    approvedCandidateId: null,
  };
}

type BundleApplyPayload = Omit<z.infer<typeof BundleApplyPayloadRawSchema>, 'caller'> & {
  readonly caller: StorageCaller;
};

function canonicalSingleCandidateValue(
  input: OrderedSingleApplyInput
): Readonly<Record<string, unknown>> {
  if (input.remove) {
    return { remove: true, document: null };
  }
  if (typeof input.text !== 'string') {
    return { remove: false, text: input.text };
  }
  const descriptor = CONFIG_KIND_DESCRIPTORS.get(input.key.kind);
  if (!descriptor) {
    return { remove: false, invalidText: input.text };
  }
  try {
    const raw = parseStrictConfigJsonc(
      input.text,
      undefined,
      `${input.key.kind}/${input.key.instanceId}`
    );
    const parsed = descriptor.parseDocument(raw, input.key);
    return { remove: false, document: parsed.document };
  } catch {
    return { remove: false, invalidText: input.text };
  }
}

function canonicalSingleSemanticInput(input: OrderedSingleApplyInput) {
  return {
    operation: 'config.apply' as const,
    actor: input.actorRef,
    scopeKind: input.key.scopeKind,
    ownerId: input.key.ownerId,
    key: input.key,
    expectedRevisionId: input.expectedRevisionId,
    remove: input.remove,
    candidate: canonicalSingleCandidateValue(input),
    reason: input.reason,
    targetGeneration: input.targetGeneration,
    rollbackSourceRevisionId: input.rollbackSourceRevisionId ?? null,
    approvedCandidateId: input.approvedCandidateId ?? null,
    ...(input.expectedWorkerStorage && input.expectedWorkerStorage.length > 0
      ? {
          expectedWorkerStorage: [...input.expectedWorkerStorage]
            .map(({ storageRef, expectedRevision }) => ({ storageRef, expectedRevision }))
            .sort((a, b) =>
              a.storageRef < b.storageRef ? -1 : a.storageRef > b.storageRef ? 1 : 0
            ),
        }
      : {}),
    ...(input.expectedProviderKey !== undefined
      ? { expectedProviderKey: input.expectedProviderKey }
      : {}),
    ...(input.expectedReadSet !== undefined ? { expectedReadSet: input.expectedReadSet } : {}),
    ...(input.initialProviderKeyRequested === true || input.initialProviderKey !== undefined
      ? { initialProviderKeyRequested: true }
      : {}),
  };
}

function singleCommandRequestKey(input: OrderedSingleApplyInput): string {
  return `config.apply:${input.key.scopeKind}:${input.key.ownerId}:${input.requestId}`;
}

function singleCommandInputHash(input: OrderedSingleApplyInput): string {
  return policyDigest(['openkit.config-apply.command.v1', canonicalSingleSemanticInput(input)]);
}

function canonicalBundleSemanticInput(input: BundleApplyPayload) {
  const normalizedBindings = {
    credentials: Object.fromEntries(
      Object.entries(input.bindings?.credentials ?? {}).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      )
    ),
    principals: Object.fromEntries(
      Object.entries(input.bindings?.principals ?? {}).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      )
    ),
    resources: Object.fromEntries(
      Object.entries(input.bindings?.resources ?? {}).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      )
    ),
  };
  const parsedManifest = ConfigBundleManifestV1Schema.safeParse(input.manifest);
  const parsedBindings = ConfigBundleTargetBindingsSchema.safeParse(normalizedBindings);
  const normalizedMembers = parsedManifest.success
    ? parsedManifest.data.documents.map((doc) => {
        const rawText = input.files[doc.path];
        const descriptor = CONFIG_KIND_DESCRIPTORS.get(doc.kind);
        if (typeof rawText === 'string' && descriptor && parsedBindings.success) {
          try {
            const key = ConfigEntityKeySchema.parse({
              scopeKind: input.scopeKind,
              ownerId: input.ownerId,
              kind: doc.kind,
              instanceId: doc.instanceId,
            });
            const rawObj = parseStrictConfigJsonc(rawText, undefined, doc.path);
            const missing = new Set<string>();
            const rebound = rebindTargetCredentials(rawObj, parsedBindings.data, missing);
            if (missing.size === 0) {
              const parsedDoc = descriptor.parseDocument(rebound, key).document;
              return {
                kind: doc.kind,
                instanceId: doc.instanceId,
                documentVersion: doc.documentVersion,
                document: parsedDoc,
              };
            }
          } catch {
            // Fall back to raw text when invalid JSONC/schema; validation will reject before commit.
          }
        }
        return {
          kind: doc.kind,
          instanceId: doc.instanceId,
          documentVersion: doc.documentVersion,
          path: doc.path,
          rawText: rawText ?? null,
        };
      })
    : {
        invalidManifest: input.manifest,
        files: Object.fromEntries(
          Object.entries(input.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        ),
      };

  return {
    operation: 'config.bundle-apply' as const,
    actor: input.actorRef,
    scopeKind: input.scopeKind,
    ownerId: input.ownerId,
    targetGeneration: input.targetGeneration,
    expectedRevisions: Object.fromEntries(
      Object.entries(input.expectedRevisions).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    ),
    requiredFeatures: parsedManifest.success ? parsedManifest.data.requiredFeatures : [],
    content: parsedManifest.success ? (parsedManifest.data.content ?? []) : [],
    members: normalizedMembers,
    bindings: normalizedBindings,
    reason: input.reason,
  };
}

function bundleCommandRequestKey(input: BundleApplyPayload): string {
  return `config.bundle-apply:${input.scopeKind}:${input.ownerId}:${input.requestId}`;
}

function bundleCommandInputHash(input: BundleApplyPayload): string {
  return policyDigest([
    'openkit.config-bundle-apply.command.v1',
    canonicalBundleSemanticInput(input),
  ]);
}

function expectedBundleKeyStrings(manifestUnknown: unknown): readonly string[] | null {
  const parsed = ConfigBundleManifestV1Schema.safeParse(manifestUnknown);
  if (!parsed.success) return null;
  return parsed.data.documents.map((doc) => `${doc.kind}/${doc.instanceId}`);
}

interface StagedResultingEntry {
  readonly key: ConfigEntityKey;
  readonly document: unknown | null;
  readonly documentDigest: string | null;
  readonly removed: boolean;
}

interface ResolvedDependencyRecord {
  readonly kind: string;
  readonly target: string;
  readonly status:
    | 'resolved'
    | 'retained-unavailable'
    | 'dependent-unavailable'
    | 'initial-provision';
  readonly revisionId?: string | null | undefined;
  readonly digest?: string | null | undefined;
  readonly detail?: string | undefined;
}

interface GatewayConcreteRouteOccurrence {
  readonly family: 'logicalModels' | 'transcription';
  readonly logicalModelId: string | null;
  readonly memberId: string;
  readonly providerProfileId: string;
  readonly providerModel: string;
  /** Collision-free canonical occurrence identity across arbitrary nonempty Gateway IDs. */
  readonly occurrenceKey: string;
}

function extractGatewayConcreteRoutes(
  gateway: GatewayConfigV1 | null
): readonly GatewayConcreteRouteOccurrence[] {
  if (!gateway) return [];
  const routes: GatewayConcreteRouteOccurrence[] = [];
  for (const model of gateway.logicalModels) {
    if (!Array.isArray(model.routes)) continue;
    for (const member of model.routes) {
      if (!isGatewayLogicalRouteMember(member)) {
        routes.push({
          family: 'logicalModels',
          logicalModelId: model.id,
          memberId: member.id,
          providerProfileId: member.providerProfileId,
          providerModel: member.providerModel,
          occurrenceKey: JSON.stringify([
            'logicalModels',
            model.id,
            member.id,
            member.providerProfileId,
            member.providerModel,
          ]),
        });
      }
    }
  }
  for (const member of gateway.transcription?.routes ?? []) {
    routes.push({
      family: 'transcription',
      logicalModelId: null,
      memberId: member.id,
      providerProfileId: member.providerProfileId,
      providerModel: member.providerModel,
      occurrenceKey: JSON.stringify([
        'transcription',
        null,
        member.id,
        member.providerProfileId,
        member.providerModel,
      ]),
    });
  }
  return routes;
}

function readResultingEntityInTx<K extends ConfigKindId, T>(
  sql: ConfigSqlHandle,
  staged: ReadonlyMap<string, StagedResultingEntry>,
  key: ConfigEntityKey,
  descriptor: ConfigKindDescriptor<K, T>
): {
  readonly revisionId: string | null;
  readonly documentDigest: string;
  readonly document: T;
} | null {
  const stagedEntry = staged.get(`${key.kind}/${key.instanceId}`);
  if (stagedEntry) {
    if (stagedEntry.removed || stagedEntry.document === null || !stagedEntry.documentDigest) {
      return null;
    }
    return {
      revisionId: null,
      documentDigest: stagedEntry.documentDigest,
      document: stagedEntry.document as T,
    };
  }
  const head = readConfigHeadInTx(sql, descriptor, key);
  if (!head || head.removed || head.document === null) return null;
  return {
    revisionId: head.revisionId,
    documentDigest: head.documentDigest,
    document: head.document,
  };
}

/**
 * Validates and hashes the concrete resolved dependency occurrences of one member against the
 * COMPLETE resulting view (`staged` overlay + SQLite heads + Core Vault references) BEFORE any
 * decision, Audit, or revision write (S2 §4.8:209-211).
 */
function resolveAndValidateDependenciesInTx(args: {
  readonly sql: ConfigSqlHandle;
  readonly coreTx?: StorageReadTx | undefined;
  readonly staged: ReadonlyMap<string, StagedResultingEntry>;
  readonly key: ConfigEntityKey;
  readonly nextDoc: unknown | null;
  readonly previousDoc: unknown | null;
  readonly remove: boolean;
  readonly initialProviderKeySecretRef?: string | null | undefined;
}): {
  readonly resolvedDependencies: readonly ResolvedDependencyRecord[];
  readonly unavailableDependents: readonly string[];
} {
  const {
    sql,
    coreTx,
    staged,
    key,
    nextDoc,
    previousDoc,
    remove,
    initialProviderKeySecretRef = null,
  } = args;
  const resolved: ResolvedDependencyRecord[] = [];
  const unavailableDependents: string[] = [];

  if (key.kind === 'gateway' && !remove && nextDoc) {
    const prevRouteOccurrences = new Set(
      extractGatewayConcreteRoutes(previousDoc as GatewayConfigV1 | null).map(
        (r) => r.occurrenceKey
      )
    );
    for (const route of extractGatewayConcreteRoutes(nextDoc as GatewayConfigV1)) {
      const provKey: ConfigEntityKey = {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'provider',
        instanceId: route.providerProfileId,
      };
      const resultingProvider = readResultingEntityInTx(
        sql,
        staged,
        provKey,
        providerKindDescriptor
      );
      if (resultingProvider && resultingProvider.document.models.includes(route.providerModel)) {
        resolved.push({
          kind: 'gateway-provider-route',
          target: route.occurrenceKey,
          status: 'resolved',
          revisionId: resultingProvider.revisionId,
          digest: resultingProvider.documentDigest,
        });
        continue;
      }
      // Permit ONLY the exact retained route occurrence (family, logical model, member,
      // providerProfileId, providerModel) that was already broken in the pre-change DB by an
      // earlier Provider removal (S2 §4.8); refuse any newly introduced occurrence even if it
      // targets the same unavailable Provider/model pair.
      const preExistingProvider = readConfigHeadInTx(sql, providerKindDescriptor, provKey);
      const alreadyUnavailableBefore =
        prevRouteOccurrences.has(route.occurrenceKey) &&
        (!preExistingProvider ||
          preExistingProvider.removed ||
          !preExistingProvider.document?.models.includes(route.providerModel));
      if (alreadyUnavailableBefore) {
        resolved.push({
          kind: 'gateway-provider-route',
          target: route.occurrenceKey,
          status: 'retained-unavailable',
        });
        continue;
      }
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Entry',
        check: 'config-dependency-unavailable',
        stage: 'validate',
      });
    }
  } else if (key.kind === 'provider') {
    const gatewayKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const resultingGateway = readResultingEntityInTx(
      sql,
      staged,
      gatewayKey,
      gatewayKindDescriptor
    );
    if (remove) {
      const deps = findGatewayMembersReferencingProvider(
        resultingGateway?.document ?? null,
        key.instanceId
      );
      for (const dep of deps) {
        unavailableDependents.push(dep);
        resolved.push({
          kind: 'provider-removed-gateway-dependent',
          target: dep,
          status: 'dependent-unavailable',
          revisionId: resultingGateway?.revisionId ?? null,
          digest: resultingGateway?.documentDigest ?? null,
        });
      }
    } else if (nextDoc) {
      const nextProvider = nextDoc as ProviderConfigV2;
      const prevProvider = previousDoc as ProviderConfigV2 | null;
      const cred = nextProvider.credentialSource;
      if (cred.kind === 'vault-key') {
        if (!coreTx) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Entry',
            check: 'config-core-tx-missing',
            stage: 'validate',
          });
        }
        const binding = inspectServerProviderKeyBindingInTx(coreTx, cred.secretRef);
        if (
          initialProviderKeySecretRef !== null &&
          initialProviderKeySecretRef === cred.secretRef
        ) {
          if (binding.state !== 'absent') {
            throw new StorageOperationRefusalError('conflict', {
              owner: 'Entry',
              check: 'config-initial-provider-key-already-exists',
              stage: 'validate',
            });
          }
          resolved.push({
            kind: 'provider-vault-key',
            target: cred.secretRef,
            status: 'initial-provision',
            detail: 'v1',
          });
        } else if (binding.state === 'active') {
          resolved.push({
            kind: 'provider-vault-key',
            target: cred.secretRef,
            status: 'resolved',
            detail: `v${binding.materialVersion}`,
          });
        } else if (
          prevProvider?.credentialSource.kind === 'vault-key' &&
          prevProvider.credentialSource.secretRef === cred.secretRef
        ) {
          resolved.push({
            kind: 'provider-vault-key',
            target: cred.secretRef,
            status: 'retained-unavailable',
          });
        } else {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Entry',
            check: 'config-dependency-unavailable',
            stage: 'validate',
          });
        }
      } else if (cred.kind === 'subscription') {
        const subId = formatSubscriptionInstanceId(cred.subscriptionProviderId, cred.accountSlotId);
        const subKey: ConfigEntityKey = {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'subscription',
          instanceId: subId,
        };
        const subHead = readResultingEntityInTx(sql, staged, subKey, subscriptionKindDescriptor);
        if (subHead) {
          resolved.push({
            kind: 'provider-subscription',
            target: subId,
            status: 'resolved',
            revisionId: subHead.revisionId,
            digest: subHead.documentDigest,
          });
        } else if (
          prevProvider?.credentialSource.kind === 'subscription' &&
          prevProvider.credentialSource.subscriptionProviderId === cred.subscriptionProviderId &&
          prevProvider.credentialSource.accountSlotId === cred.accountSlotId
        ) {
          resolved.push({
            kind: 'provider-subscription',
            target: subId,
            status: 'retained-unavailable',
          });
        } else {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Entry',
            check: 'config-dependency-unavailable',
            stage: 'validate',
          });
        }
      } else if (cred.kind === 'local-backend') {
        const localKey: ConfigEntityKey = {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'local-ai',
          instanceId: cred.backendId,
        };
        const localHead = readResultingEntityInTx(sql, staged, localKey, localAiKindDescriptor);
        if (localHead) {
          resolved.push({
            kind: 'provider-local-backend',
            target: cred.backendId,
            status: 'resolved',
            revisionId: localHead.revisionId,
            digest: localHead.documentDigest,
          });
        } else if (
          prevProvider?.credentialSource.kind === 'local-backend' &&
          prevProvider.credentialSource.backendId === cred.backendId
        ) {
          resolved.push({
            kind: 'provider-local-backend',
            target: cred.backendId,
            status: 'retained-unavailable',
          });
        } else {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Entry',
            check: 'config-dependency-unavailable',
            stage: 'validate',
          });
        }
      }

      // If a non-removal Provider replacement drops a model still referenced by the resulting
      // Gateway, refuse before writing (S2 §4.8 / configuration-candidate.ts).
      if (resultingGateway) {
        const nextModels = new Set(nextProvider.models);
        const prevModels = new Set(prevProvider?.models ?? []);
        for (const route of extractGatewayConcreteRoutes(resultingGateway.document)) {
          if (route.providerProfileId !== nextProvider.id) continue;
          if (nextModels.has(route.providerModel)) {
            resolved.push({
              kind: 'provider-gateway-route-bound',
              target: route.occurrenceKey,
              status: 'resolved',
              revisionId: resultingGateway.revisionId,
              digest: resultingGateway.documentDigest,
            });
          } else if (prevModels.has(route.providerModel)) {
            throw new StorageOperationRefusalError('conflict', {
              owner: 'Entry',
              check: 'config-dependency-unavailable',
              stage: 'validate',
            });
          }
        }
      }
    }
  } else if (key.kind === 'agent' && !remove && nextDoc) {
    const agent = nextDoc as AgentConfigV2;
    const gatewayKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const resultingGateway = readResultingEntityInTx(
      sql,
      staged,
      gatewayKey,
      gatewayKindDescriptor
    );
    const modelIds = new Set<string>([
      agent.models.preferredLogicalModelId,
      ...agent.models.allowedLogicalModelIds,
    ]);
    const gwModels = new Set(resultingGateway?.document.logicalModels.map((m) => m.id) ?? []);
    for (const modelId of [...modelIds].sort()) {
      resolved.push({
        kind: 'agent-logical-model',
        target: modelId,
        status: gwModels.has(modelId) ? 'resolved' : 'retained-unavailable',
        revisionId: resultingGateway?.revisionId ?? null,
        digest: resultingGateway?.documentDigest ?? null,
      });
    }
  } else if (key.kind === 'workspace.settings' && !remove && nextDoc && coreTx) {
    const settings = nextDoc as WorkspaceSettingsConfigV2;
    const agentIds = new Set<string>();
    if (settings.defaultAgentId) agentIds.add(settings.defaultAgentId);
    for (const entry of settings.agents) {
      if (typeof entry === 'string') agentIds.add(entry);
    }
    const coreSql = wrapReadTx(coreTx);
    if (hasConfigTables(coreTx)) {
      for (const agentId of [...agentIds].sort()) {
        const agentHead = readConfigHeadInTx(coreSql, agentKindDescriptor, {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'agent',
          instanceId: agentId,
        });
        resolved.push({
          kind: 'workspace-agent-ref',
          target: agentId,
          status: agentHead && !agentHead.removed ? 'resolved' : 'retained-unavailable',
          revisionId: agentHead?.revisionId ?? null,
          digest: agentHead?.documentDigest ?? null,
        });
      }
    }
  }

  resolved.sort((a, b) =>
    a.kind !== b.kind
      ? a.kind < b.kind
        ? -1
        : 1
      : a.target < b.target
        ? -1
        : a.target > b.target
          ? 1
          : 0
  );
  return {
    resolvedDependencies: resolved,
    unavailableDependents: [...new Set(unavailableDependents)].sort(),
  };
}

interface StoredRevisionEvidenceRow {
  readonly scope_kind: ConfigScopeKind;
  readonly owner_id: string;
  readonly kind: ConfigKindId;
  readonly instance_id: string;
  readonly revision_id: string;
  readonly predecessor_id: string | null;
  readonly document_digest: string;
  readonly removed: number;
  readonly published_at: string;
  readonly decision_id: string | null;
  readonly audit_event_id: string;
  readonly target_generation: string;
  readonly request_key: string | null;
  readonly input_hash: string | null;
  readonly rollback_source_revision_id: string | null;
}

/**
 * Verifies durable reciprocal evidence (`config_revisions` <-> `permission_decisions` <-> `audit_events`),
 * full decision target/action/rollback/input summary binding, orphan Audit absence, and 7-day
 * publication-age / receipt-lifetime parity (A-PRT-106/109, S2 §4.8).
 *
 * Proof completeness ALWAYS precedes input-hash conflict classification so damaged evidence
 * fails closed as `'unknown'` (`409 recovery_required`) even when the retry changes input.
 */
/** Validates one persisted `config_revisions` key against the closed entity schema and bound scope. */
function parseStoredConfigKey(
  raw: {
    readonly scopeKind: string;
    readonly ownerId: string;
    readonly kind: string;
    readonly instanceId: string;
  },
  expected: { readonly scopeKind: ConfigScopeKind; readonly ownerId: string }
): ConfigEntityKey | null {
  if (raw.scopeKind !== expected.scopeKind || raw.ownerId !== expected.ownerId) {
    return null;
  }
  const parsed = ConfigEntityKeySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function verifyConfigPublicationEvidenceInTx(
  tx: StorageReadTx,
  args: {
    readonly operation: 'config.apply' | 'config.bundle-apply';
    readonly scopeKind: ConfigScopeKind;
    readonly ownerId: string;
    readonly requestId: string;
    readonly commandRequestKey: string;
    readonly commandInputHash: string;
    readonly expectedSingleKey?: ConfigEntityKey | undefined;
    readonly expectedBundleKeys?: readonly string[] | null | undefined;
    readonly mode: 'live-receipt-proof' | 'live-receipt' | 'miss';
    readonly nowMs: number;
    readonly expiredReceipt: StoredIdempotencyReceipt | null;
  }
): EarlierRequest {
  if (!hasConfigTables(tx)) {
    return args.mode === 'miss' ? 'never-happened' : 'unknown';
  }
  const expectedWorkspaceId = args.scopeKind === 'workspace' ? args.ownerId : null;
  const rows =
    args.operation === 'config.apply'
      ? tx.all<StoredRevisionEvidenceRow>(
          `SELECT scope_kind, owner_id, kind, instance_id, revision_id, predecessor_id,
                  document_digest, removed, published_at, decision_id, audit_event_id,
                  target_generation, request_key, input_hash, rollback_source_revision_id
           FROM config_revisions
           WHERE scope_kind = ? AND owner_id = ? AND request_key = ?
           ORDER BY kind ASC, instance_id ASC`,
          args.scopeKind,
          args.ownerId,
          args.commandRequestKey
        )
      : (() => {
          const prefix = `${args.commandRequestKey}:`;
          return tx.all<StoredRevisionEvidenceRow>(
            `SELECT scope_kind, owner_id, kind, instance_id, revision_id, predecessor_id,
                    document_digest, removed, published_at, decision_id, audit_event_id,
                    target_generation, request_key, input_hash, rollback_source_revision_id
             FROM config_revisions
             WHERE scope_kind = ? AND owner_id = ? AND substr(request_key, 1, ?) = ?
             ORDER BY request_key ASC`,
            args.scopeKind,
            args.ownerId,
            prefix.length,
            prefix
          );
        })();

  const requestAudits = tx.all<{
    readonly audit_event_id: string;
    readonly workspace_id: string | null;
    readonly request_id: string | null;
    readonly action: string;
    readonly outcome: string;
    readonly resource: string | null;
    readonly permission_decision_id: string | null;
  }>(
    `SELECT audit_event_id, workspace_id, request_id, action, outcome, resource, permission_decision_id
     FROM audit_events
     WHERE action = ? AND request_id = ? AND ((? IS NULL AND workspace_id IS NULL) OR workspace_id = ?)`,
    args.operation,
    args.requestId,
    expectedWorkspaceId,
    expectedWorkspaceId
  );

  if (rows.length === 0) {
    // Surviving live receipt, Audit, or expired receipt with missing revision is uncertain -> recovery_required.
    if (args.mode !== 'miss' || requestAudits.length > 0 || args.expiredReceipt !== null) {
      return 'unknown';
    }
    return 'never-happened';
  }

  // 1. Verify full reciprocal proof, uniform publication instant, & decision summary binding FIRST
  // (before age or input comparison!).
  if (args.operation === 'config.apply' && rows.length !== 1) {
    return 'unknown';
  }
  if (requestAudits.length !== rows.length) {
    return 'unknown';
  }
  const auditById = new Map(requestAudits.map((a) => [a.audit_event_id, a]));
  const storedInputHash = rows[0]!.input_hash;
  if (!storedInputHash) return 'unknown';

  // All members committed in one bundle share the exact original publication instant (`ctx.now`).
  // Any mismatch across members is a durable contradiction -> fail closed as recovery_required.
  const canonicalPublishedAt = rows[0]!.published_at;
  const canonicalPublishedMs = Date.parse(canonicalPublishedAt);
  if (!canonicalPublishedAt || !Number.isFinite(canonicalPublishedMs)) {
    return 'unknown';
  }

  for (const row of rows) {
    if (
      !row.decision_id ||
      !row.audit_event_id ||
      !row.input_hash ||
      row.input_hash !== storedInputHash ||
      row.published_at !== canonicalPublishedAt
    ) {
      return 'unknown';
    }

    const decision = tx.get<{
      readonly decision_id: string;
      readonly owner_scope: string;
      readonly workspace_id: string | null;
      readonly audit_event_id: string | null;
      readonly result: string;
      readonly resource_summary_json: string | null;
      readonly context_summary_json: string | null;
    }>(
      `SELECT decision_id, owner_scope, workspace_id, audit_event_id, result,
              resource_summary_json, context_summary_json
       FROM permission_decisions
       WHERE decision_id = ?`,
      row.decision_id
    );
    if (
      !decision ||
      decision.owner_scope !== args.scopeKind ||
      decision.workspace_id !== expectedWorkspaceId ||
      decision.audit_event_id !== row.audit_event_id ||
      decision.result !== 'allow' ||
      !decision.resource_summary_json ||
      !decision.context_summary_json
    ) {
      return 'unknown';
    }

    let resourceSummary: Record<string, unknown>;
    let contextSummary: Record<string, unknown>;
    try {
      resourceSummary = JSON.parse(decision.resource_summary_json) as Record<string, unknown>;
      contextSummary = JSON.parse(decision.context_summary_json) as Record<string, unknown>;
    } catch {
      return 'unknown';
    }

    const rowKey = parseStoredConfigKey(
      {
        scopeKind: row.scope_kind,
        ownerId: row.owner_id,
        kind: row.kind,
        instanceId: row.instance_id,
      },
      { scopeKind: args.scopeKind, ownerId: args.ownerId }
    );
    if (!rowKey) {
      return 'unknown';
    }
    const expectedAction: ConfigPublicationMember['action'] =
      row.removed === 1
        ? 'remove'
        : row.predecessor_id === null
          ? 'create'
          : row.rollback_source_revision_id !== null
            ? 'rollback'
            : 'replace';
    const expectedDocDigest = row.removed === 1 ? null : row.document_digest;

    if (
      !isDeepStrictEqual(resourceSummary.key, rowKey) ||
      resourceSummary.action !== expectedAction ||
      resourceSummary.expectedRevisionId !== row.predecessor_id ||
      resourceSummary.documentDigest !== expectedDocDigest ||
      resourceSummary.rollbackSourceRevisionId !== row.rollback_source_revision_id ||
      contextSummary.operation !== args.operation ||
      contextSummary.requestId !== args.requestId ||
      contextSummary.targetGeneration !== row.target_generation ||
      contextSummary.inputHash !== row.input_hash
    ) {
      return 'unknown';
    }

    const audit = auditById.get(row.audit_event_id);
    const expectedResource = `${row.scope_kind}:${row.owner_id}:${row.kind}:${row.instance_id}`;
    if (
      !audit ||
      audit.workspace_id !== expectedWorkspaceId ||
      audit.request_id !== args.requestId ||
      audit.action !== args.operation ||
      audit.outcome !== 'succeeded' ||
      audit.permission_decision_id !== row.decision_id ||
      audit.resource !== expectedResource
    ) {
      return 'unknown';
    }
  }

  // For live-receipt pre-conflict verification (inside `authorizeReplay`), durable proof
  // completeness is now confirmed; leave receipt input-hash conflict checking in its own domain.
  if (args.mode === 'live-receipt-proof') {
    return { repeats: args.commandRequestKey };
  }

  // 2. On receipt miss (expired or absent), verify publication age & receipt lifetime (A-PRT-106/109).
  if (args.mode === 'miss') {
    const ttlExpiredByPublishedAt = args.nowMs >= canonicalPublishedMs + DEFAULT_IDEMPOTENCY_TTL_MS;
    if (args.expiredReceipt !== null) {
      const createdAtMs = Date.parse(args.expiredReceipt.createdAt);
      const expiresAtMs = args.expiredReceipt.expiresAt
        ? Date.parse(args.expiredReceipt.expiresAt)
        : Number.NaN;
      if (
        !Number.isFinite(createdAtMs) ||
        !Number.isFinite(expiresAtMs) ||
        expiresAtMs - createdAtMs !== DEFAULT_IDEMPOTENCY_TTL_MS ||
        expiresAtMs > args.nowMs ||
        !ttlExpiredByPublishedAt
      ) {
        return 'unknown';
      }
    } else if (!ttlExpiredByPublishedAt) {
      // Missing required receipt before 7-day retention elapsed is premature loss -> recovery_required.
      return 'unknown';
    }
  }

  // 3. Compare command input hash ONLY after proof completeness and lifetime checks pass.
  if (storedInputHash !== args.commandInputHash) {
    return 'key-used';
  }

  // 4. Verify matching key(s) for same-input replay.
  if (args.operation === 'config.apply') {
    if (
      !args.expectedSingleKey ||
      rows[0]!.kind !== args.expectedSingleKey.kind ||
      rows[0]!.instance_id !== args.expectedSingleKey.instanceId
    ) {
      return 'unknown';
    }
  } else {
    if (!args.expectedBundleKeys || args.expectedBundleKeys.length === 0) {
      return 'unknown';
    }
    const expectedSorted = [...args.expectedBundleKeys].sort();
    const actualSorted = rows.map((r) => `${r.kind}/${r.instance_id}`).sort();
    if (
      expectedSorted.length !== actualSorted.length ||
      expectedSorted.some((k, idx) => actualSorted[idx] !== k)
    ) {
      return 'unknown';
    }
  }

  return { repeats: args.commandRequestKey };
}

function readTrustedGenerationDigestInTx(
  ctx: {
    readonly scope: StorageScope;
    readonly tx?: StorageReadTx | undefined;
    readonly readTx?: StorageReadTx | undefined;
    readonly coreTx?: StorageReadTx | undefined;
    readonly generation?: number | undefined;
  },
  scopeKind: ConfigScopeKind,
  ownerId: string
): string {
  const coreTx = ctx.scope === 'core' ? (ctx.readTx ?? ctx.tx) : ctx.coreTx;
  if (!coreTx) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Entry',
      check: 'config-core-tx-missing',
      stage: 'validate',
    });
  }
  const generation = readRevisionGenerationContextInTx(
    coreTx,
    scopeKind === 'workspace' ? [ownerId] : []
  );
  if (scopeKind === 'workspace') {
    const ws = generation.workspaces[0];
    if (!ws || ws.activeDbGeneration !== ctx.generation) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Entry',
        check: 'config-workspace-generation-mismatch',
        stage: 'validate',
      });
    }
  }
  return generation.generationDigest;
}

function assertExpectedWorkerStorageInTx(
  ownerTx: StorageReadTx | undefined,
  expected: readonly { readonly storageRef: string; readonly expectedRevision: number }[]
): void {
  if (!ownerTx) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Entry',
      check: 'config-expected-worker-storage-unavailable',
      stage: 'validate',
    });
  }
  const hasTable =
    ownerTx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'worker_storage_bindings'`
    )?.ok === 1;
  if (!hasTable) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Entry',
      check: 'config-expected-worker-storage-unavailable',
      stage: 'validate',
    });
  }
  for (const item of expected) {
    const row = ownerTx.get<{ readonly revision: number; readonly state: string }>(
      `SELECT revision, state FROM worker_storage_bindings WHERE storage_ref = ?`,
      item.storageRef
    );
    if (
      !row ||
      row.revision !== item.expectedRevision ||
      row.state === 'deleting' ||
      row.state === 'purged' ||
      row.state === 'unknown'
    ) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Entry',
        check: 'config-expected-worker-storage-stale',
        stage: 'validate',
      });
    }
  }
}

function executeOrderedSingleApply(
  ctx: StorageWriteContext,
  input: OrderedSingleApplyInput,
  grant: ConfigPublicationGrant,
  options?: { readonly commandInputHashOverride?: string | undefined }
): ConfigApplyTextResult {
  if (input.approvedCandidateId !== undefined && input.approvedCandidateId !== null) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Entry',
      check: 'config-approved-candidate-unsupported',
      stage: 'validate',
    });
  }
  requireConfigTablesInWriteTx(ctx.readTx);
  const trustedGeneration = readTrustedGenerationDigestInTx(
    ctx,
    input.key.scopeKind,
    input.key.ownerId
  );
  if (input.targetGeneration !== trustedGeneration) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Entry',
      check: 'config-target-generation-stale',
      stage: 'validate',
    });
  }

  const sql = wrapWriteTx(ctx.tx);
  const descriptor = requireDescriptor(input.key.kind);
  const meta = CONFIG_KIND_METADATA[input.key.kind];
  if (!meta.supportedScopes.includes(input.key.scopeKind)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Entry',
      check: 'config-scope-unsupported',
      stage: 'validate',
    });
  }

  const provisioningInitialProviderKey =
    input.initialProviderKeyRequested === true || input.initialProviderKey !== undefined;
  const rollbackSourceRevisionId = input.rollbackSourceRevisionId ?? null;
  if (provisioningInitialProviderKey) {
    if (
      ctx.scope !== 'core' ||
      input.key.scopeKind !== 'server' ||
      input.key.ownerId !== 'server' ||
      input.key.kind !== 'provider' ||
      input.remove ||
      input.expectedRevisionId !== null ||
      rollbackSourceRevisionId !== null ||
      input.expectedProviderKey !== undefined
    ) {
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'Entry',
        check: 'config-initial-provider-key-not-allowed',
        stage: 'validate',
      });
    }
  }

  if (
    input.key.scopeKind === 'server' &&
    input.key.kind === 'gateway' &&
    !input.remove &&
    input.expectedRevisionId !== null &&
    input.expectedReadSet === undefined
  ) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Entry',
      check: 'config-read-set-required',
      stage: 'validate',
    });
  }

  const currentHead = readConfigHeadInTx(sql, descriptor, input.key);
  const currentHeadId = currentHead?.revisionId ?? null;
  if (input.expectedRevisionId !== currentHeadId) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Entry',
      check: 'config-expected-revision-stale',
      stage: 'validate',
    });
  }

  if (input.expectedWorkerStorage && input.expectedWorkerStorage.length > 0) {
    assertExpectedWorkerStorageInTx(ctx.ownerTx, input.expectedWorkerStorage);
  }
  if (input.remove && rollbackSourceRevisionId !== null) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Entry',
      check: 'config-remove-rollback-conflict',
      stage: 'validate',
    });
  }

  let parsedDoc: unknown = null;
  let documentDigest: string | null = null;
  let warnings: readonly ConfigExtensionWarning[] = [];
  if (input.remove) {
    if (!meta.removable) {
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'Entry',
        check: 'config-kind-not-removable',
        stage: 'validate',
      });
    }
  } else {
    if (typeof input.text !== 'string') {
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'Entry',
        check: 'config-text-required',
        stage: 'validate',
      });
    }
    try {
      const raw = parseStrictConfigJsonc(
        input.text,
        undefined,
        `${input.key.kind}/${input.key.instanceId}`
      );
      const parsed = descriptor.parseDocument(raw, input.key);
      parsedDoc = parsed.document;
      warnings = parsed.warnings;
      documentDigest = descriptor.computeDocumentDigest(parsed.document);
    } catch (error) {
      rethrowAsStorageRefusal(error, 'config-document-invalid');
    }
  }

  const diff = descriptor.diff({
    key: input.key,
    base: currentHead?.document ?? null,
    next: parsedDoc,
    remove: input.remove,
  });
  if (!diff.nonLockoutOk) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Entry',
      check: 'config-lockout-refused',
      stage: 'validate',
    });
  }

  // Verify rollback source against the SAME key's immutable historical revision and exact digest.
  if (rollbackSourceRevisionId !== null) {
    const sourceRev = readConfigRevisionInTx(sql, descriptor, input.key, rollbackSourceRevisionId);
    if (!sourceRev || sourceRev.removed || sourceRev.documentDigest !== documentDigest) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Entry',
        check: 'config-rollback-source-mismatch',
        stage: 'validate',
      });
    }
  }

  const removesChannelRefusal =
    input.key.kind === 'workspace.settings' &&
    !input.remove &&
    (currentHead?.document as { channels?: string } | null)?.channels === 'off' &&
    (parsedDoc as { channels?: string } | null)?.channels !== 'off';

  const action: ConfigPublicationMember['action'] = input.remove
    ? 'remove'
    : input.expectedRevisionId === null
      ? 'create'
      : rollbackSourceRevisionId !== null
        ? 'rollback'
        : 'replace';

  let initialProviderKeySecretRef: string | null = null;
  if (provisioningInitialProviderKey) {
    const candidateProvider = parsedDoc as ProviderConfigV2 | null;
    if (!candidateProvider || candidateProvider.credentialSource.kind !== 'vault-key') {
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'Entry',
        check: 'config-initial-provider-key-not-allowed',
        stage: 'validate',
      });
    }
    initialProviderKeySecretRef = candidateProvider.credentialSource.secretRef;
    if (
      input.initialProviderKey !== undefined &&
      input.initialProviderKey.secretRef !== initialProviderKeySecretRef
    ) {
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'Entry',
        check: 'config-initial-provider-key-mismatch',
        stage: 'validate',
      });
    }
  }

  const singleStaged = new Map<string, StagedResultingEntry>([
    [
      `${input.key.kind}/${input.key.instanceId}`,
      {
        key: input.key,
        document: parsedDoc,
        documentDigest,
        removed: input.remove,
      },
    ],
  ]);
  const depCheck = resolveAndValidateDependenciesInTx({
    sql,
    coreTx: ctx.scope === 'core' ? ctx.readTx : ctx.coreTx,
    staged: singleStaged,
    key: input.key,
    nextDoc: parsedDoc,
    previousDoc: currentHead?.document ?? null,
    remove: input.remove,
    initialProviderKeySecretRef,
  });

  if (initialProviderKeySecretRef !== null && input.initialProviderKey === undefined) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Entry',
      check: 'config-initial-provider-key-missing-material',
      stage: 'validate',
    });
  }

  const currentProviderDoc =
    input.key.scopeKind === 'server' &&
    input.key.kind === 'provider' &&
    currentHead &&
    !currentHead.removed
      ? (currentHead.document as ProviderConfigV2 | null)
      : null;
  const removingVaultKeySecretRef =
    input.remove && currentProviderDoc?.credentialSource.kind === 'vault-key'
      ? currentProviderDoc.credentialSource.secretRef
      : null;

  const resolvedDependencies = [...depCheck.resolvedDependencies];
  if (input.expectedReadSet !== undefined) {
    if (
      input.expectedReadSet.expectedRevision !== input.expectedRevisionId ||
      input.expectedReadSet.targetGeneration !== input.targetGeneration ||
      input.expectedReadSet.targetGeneration !== trustedGeneration ||
      !isDeepStrictEqual(input.expectedReadSet.dependencies, resolvedDependencies)
    ) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Entry',
        check: 'config-read-set-stale',
        stage: 'validate',
      });
    }
  }
  if (removingVaultKeySecretRef !== null) {
    if (!input.expectedProviderKey) {
      throw new StorageOperationRefusalError('invalid_request', {
        owner: 'Entry',
        check: 'config-expected-provider-key-required',
        stage: 'validate',
      });
    }
    if (input.expectedProviderKey.secretRef !== removingVaultKeySecretRef) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Entry',
        check: 'config-expected-provider-key-mismatch',
        stage: 'validate',
      });
    }
    const actualBinding = inspectServerProviderKeyBindingInTx(
      ctx.readTx,
      removingVaultKeySecretRef
    );
    if (
      actualBinding.state !== input.expectedProviderKey.state ||
      (actualBinding.state === 'active' &&
        input.expectedProviderKey.state === 'active' &&
        actualBinding.materialVersion !== input.expectedProviderKey.materialVersion)
    ) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Entry',
        check: 'config-expected-provider-key-stale',
        stage: 'validate',
      });
    }
    resolvedDependencies.push({
      kind: 'provider-removed-vault-key',
      target: removingVaultKeySecretRef,
      status: 'resolved',
      detail:
        actualBinding.state === 'active'
          ? `v${actualBinding.materialVersion}`
          : actualBinding.state,
    });
  } else if (input.expectedProviderKey !== undefined) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Entry',
      check: 'config-expected-provider-key-unexpected',
      stage: 'validate',
    });
  }

  const commandRequestKey = singleCommandRequestKey(input);
  const commandInputHash = options?.commandInputHashOverride ?? singleCommandInputHash(input);
  const dependenciesDigest = policyDigest([
    'openkit.config-apply.dependencies.v2',
    trustedGeneration,
    rollbackSourceRevisionId,
    resolvedDependencies,
    [...new Set([...diff.unavailableDependents, ...depCheck.unavailableDependents])].sort(),
  ]);

  const member: ConfigPublicationMember = {
    key: input.key,
    action,
    expectedRevisionId: input.expectedRevisionId,
    documentDigest,
    widening: diff.widening,
    removesChannelRefusal,
    rollbackSourceRevisionId,
    targetGeneration: trustedGeneration,
    inputHash: commandInputHash,
    dependenciesDigest,
  };

  grant.check(member);
  const { decisionId, auditEventId } = grant.record(ctx, member);

  try {
    const published = publishConfigRevisionInTx(sql, descriptor, {
      key: input.key,
      expectedRevisionId: input.expectedRevisionId,
      document: parsedDoc,
      remove: input.remove,
      proposer: input.actorRef as ActorRef,
      reason: input.reason,
      decisionId,
      auditEventId,
      publishedAt: ctx.now,
      targetGeneration: trustedGeneration,
      requestKey: commandRequestKey,
      inputHash: commandInputHash,
      rollbackSourceRevisionId,
    });
    let withdrawnProviderKeyReferenceId: string | null = null;
    if (removingVaultKeySecretRef !== null && input.expectedProviderKey) {
      const withdrawal = withdrawServerProviderKeyInTx(ctx.tx, {
        secretRef: removingVaultKeySecretRef,
        expectedBinding: input.expectedProviderKey,
        actor: input.actorRef as ActorRef,
        now: ctx.now,
      });
      withdrawnProviderKeyReferenceId = withdrawal.withdrewActiveKey
        ? withdrawal.referenceId
        : null;
    }
    let provisionedProviderKeyReference: VaultReferenceRecord | undefined;
    if (initialProviderKeySecretRef !== null && input.initialProviderKey) {
      const provisioned = provisionServerProviderKeyInTx(ctx.tx, {
        secretRef: initialProviderKeySecretRef,
        sealed: input.initialProviderKey.sealed,
        actor: input.actorRef as ActorRef,
        now: ctx.now,
      });
      provisionedProviderKeyReference = provisioned.reference;
    }
    return {
      revision: published.revision,
      horizons: diff.horizons,
      warnings,
      ...(withdrawnProviderKeyReferenceId ? { withdrawnProviderKeyReferenceId } : {}),
      ...(provisionedProviderKeyReference ? { provisionedProviderKeyReference } : {}),
    };
  } catch (error) {
    rethrowAsStorageRefusal(error, 'config-publish-revision');
  }
}

function projectSingleApplyAnswer(
  tx: StorageReadTx,
  input: OrderedSingleApplyInput,
  source: {
    readonly written?: ConfigApplyTextResult | undefined;
    readonly receipt?: StoredIdempotencyReceipt | null | undefined;
  },
  options?: { readonly commandInputHashOverride?: string | undefined }
): ConfigApplyTextResult {
  const commandRequestKey = singleCommandRequestKey(input);
  const evidence = verifyConfigPublicationEvidenceInTx(tx, {
    operation: 'config.apply',
    scopeKind: input.key.scopeKind,
    ownerId: input.key.ownerId,
    requestId: input.requestId,
    commandRequestKey,
    commandInputHash: options?.commandInputHashOverride ?? singleCommandInputHash(input),
    expectedSingleKey: input.key,
    mode: source.receipt ? 'live-receipt' : 'miss',
    nowMs: Date.now(),
    expiredReceipt: null,
  });
  if (typeof evidence !== 'object') {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Entry',
      check: 'config-apply-evidence-invalid',
      stage: 'replay',
    });
  }
  const row = tx.get<{ readonly revision_id: string }>(
    `SELECT revision_id FROM config_revisions
     WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND request_key = ?`,
    input.key.scopeKind,
    input.key.ownerId,
    input.key.kind,
    input.key.instanceId,
    commandRequestKey
  );
  if (!row) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Entry',
      check: 'config-apply-replay-revision-missing',
      stage: 'replay',
    });
  }
  const sql = wrapReadTx(tx);
  const descriptor = requireDescriptor(input.key.kind);
  const revision = readConfigRevisionInTx(sql, descriptor, input.key, row.revision_id);
  if (!revision) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Entry',
      check: 'config-apply-replay-body-missing',
      stage: 'replay',
    });
  }
  const predecessor = revision.predecessorId
    ? readConfigRevisionInTx(sql, descriptor, input.key, revision.predecessorId)
    : null;
  const diff = descriptor.diff({
    key: input.key,
    base: predecessor?.document ?? null,
    next: revision.document,
    remove: revision.removed,
  });
  let warnings: readonly ConfigExtensionWarning[] = [];
  if (!revision.removed && typeof input.text === 'string') {
    try {
      const raw = parseStrictConfigJsonc(
        input.text,
        undefined,
        `${input.key.kind}/${input.key.instanceId}`
      );
      warnings = descriptor.parseDocument(raw, input.key).warnings;
    } catch {
      warnings = [];
    }
  }
  const predecessorProvider =
    revision.removed &&
    input.key.scopeKind === 'server' &&
    input.key.kind === 'provider' &&
    predecessor &&
    !predecessor.removed
      ? (predecessor.document as ProviderConfigV2 | null)
      : null;
  const withdrawnProviderKeyReferenceId =
    predecessorProvider?.credentialSource.kind === 'vault-key' &&
    input.expectedProviderKey?.state === 'active' &&
    predecessorProvider.credentialSource.secretRef === input.expectedProviderKey.secretRef
      ? input.expectedProviderKey.secretRef.slice('vault://'.length)
      : null;
  return {
    revision,
    horizons: diff.horizons,
    warnings,
    ...(withdrawnProviderKeyReferenceId ? { withdrawnProviderKeyReferenceId } : {}),
  };
}

function verifyCommittedInitialBrowserOriginRevisionInTx(
  tx: StorageReadTx,
  args: {
    readonly commandRequestKey: string;
    readonly expectedOrigin?: string | undefined;
  }
): { readonly origin: string; readonly previousOrigin: string | null } | null {
  const row = tx.get<{
    readonly revision_id: string;
    readonly decision_id: string | null;
  }>(
    `SELECT revision_id, decision_id FROM config_revisions
     WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND request_key = ?`,
    INITIAL_BROWSER_ORIGIN_KEY.scopeKind,
    INITIAL_BROWSER_ORIGIN_KEY.ownerId,
    INITIAL_BROWSER_ORIGIN_KEY.kind,
    INITIAL_BROWSER_ORIGIN_KEY.instanceId,
    args.commandRequestKey
  );
  if (!row || !row.decision_id) return null;

  const decision = tx.get<{
    readonly action: string;
    readonly reason_code: string;
  }>(`SELECT action, reason_code FROM permission_decisions WHERE decision_id = ?`, row.decision_id);
  if (
    !decision ||
    decision.action !== INITIAL_BROWSER_ORIGIN_DECISION_ACTION ||
    decision.reason_code !== INITIAL_BROWSER_ORIGIN_DECISION_REASON
  ) {
    return null;
  }

  const sql = wrapReadTx(tx);
  const revision = readConfigRevisionInTx(
    sql,
    serverRuntimeKindDescriptor,
    INITIAL_BROWSER_ORIGIN_KEY,
    row.revision_id
  );
  if (!revision || revision.removed || !revision.document || !revision.predecessorId) {
    return null;
  }
  const committedOrigin = parseInitialBrowserOrigin(revision.document.server?.publicBaseUrl);
  if (!committedOrigin) return null;
  if (args.expectedOrigin !== undefined && committedOrigin !== args.expectedOrigin) {
    return null;
  }

  const predecessor = readConfigRevisionInTx(
    sql,
    serverRuntimeKindDescriptor,
    INITIAL_BROWSER_ORIGIN_KEY,
    revision.predecessorId
  );
  if (!predecessor || predecessor.removed || !predecessor.document) {
    return null;
  }

  let expectedDigest: string;
  try {
    const expectedDoc = serverRuntimeKindDescriptor.parseDocument(
      {
        ...predecessor.document,
        server: {
          ...(predecessor.document.server ?? {}),
          publicBaseUrl: committedOrigin,
        },
      },
      INITIAL_BROWSER_ORIGIN_KEY
    ).document;
    expectedDigest = serverRuntimeKindDescriptor.computeDocumentDigest(expectedDoc);
  } catch {
    return null;
  }
  if (revision.documentDigest !== expectedDigest) {
    return null;
  }

  return {
    origin: committedOrigin,
    previousOrigin: predecessor.document.server?.publicBaseUrl ?? null,
  };
}

function projectInitialBrowserOriginAnswer(
  tx: StorageReadTx,
  input: ApplyInitialBrowserOriginPayload,
  source: {
    readonly written?: InitialBrowserOriginApplyResult | undefined;
    readonly receipt?: StoredIdempotencyReceipt | null | undefined;
  }
): InitialBrowserOriginApplyResult {
  const commandRequestKey = initialBrowserOriginRequestKey(input.requestId);
  const commandInputHash = initialBrowserOriginCommandInputHash(input);
  const projected = projectSingleApplyAnswer(
    tx,
    initialBrowserOriginPlaceholderOrderedInput(input),
    source,
    { commandInputHashOverride: commandInputHash }
  );
  const verified = verifyCommittedInitialBrowserOriginRevisionInTx(tx, {
    commandRequestKey,
    expectedOrigin: input.origin,
  });
  if (!verified) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Entry',
      check: 'initial-browser-origin-replay-integrity',
      stage: 'replay',
    });
  }
  return {
    ...projected,
    previousOrigin: verified.previousOrigin,
  };
}

function executeOrderedBundleApply(
  ctx: StorageWriteContext,
  input: BundleApplyPayload,
  grant: ConfigPublicationGrant
): ConfigBundleApplyResult {
  requireConfigTablesInWriteTx(ctx.readTx);
  const trustedGeneration = readTrustedGenerationDigestInTx(ctx, input.scopeKind, input.ownerId);
  if (input.targetGeneration !== trustedGeneration) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Entry',
      check: 'config-bundle-target-generation-stale',
      stage: 'validate',
    });
  }
  const expectedKeys = expectedBundleKeyStrings(input.manifest);
  if (!expectedKeys || expectedKeys.length === 0) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Entry',
      check: 'config-bundle-empty',
      stage: 'validate',
    });
  }

  const commandRequestKey = bundleCommandRequestKey(input);
  const commandInputHash = bundleCommandInputHash(input);
  const bindingsDigest = policyDigest(['openkit.config-bundle.bindings.v1', input.bindings ?? {}]);
  const writeSql = wrapWriteTx(ctx.tx);
  const coreReadTx = ctx.scope === 'core' ? ctx.readTx : ctx.coreTx;
  const memberDependencyDigests = new Map<string, string>();

  const validateAndBindResultingSet = (
    allMembers: readonly ConfigBundlePreparedCheckMember[]
  ): void => {
    const staged = new Map<string, StagedResultingEntry>(
      allMembers.map((m) => [
        m.keyString,
        {
          key: m.key,
          document: m.parsedDoc,
          documentDigest: m.documentDigest,
          removed: false,
        },
      ])
    );
    for (const m of allMembers) {
      const depCheck = resolveAndValidateDependenciesInTx({
        sql: writeSql,
        coreTx: coreReadTx,
        staged,
        key: m.key,
        nextDoc: m.parsedDoc,
        previousDoc: m.previousDoc,
        remove: false,
      });
      memberDependencyDigests.set(
        m.keyString,
        policyDigest([
          'openkit.config-bundle.dependencies.v2',
          trustedGeneration,
          bindingsDigest,
          depCheck.resolvedDependencies,
          [...new Set([...m.unavailableDependents, ...depCheck.unavailableDependents])].sort(),
        ])
      );
    }
  };

  const toPolicyMember = (m: ConfigBundlePreparedCheckMember): ConfigPublicationMember => {
    const dependenciesDigest = memberDependencyDigests.get(m.keyString);
    if (!dependenciesDigest) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Entry',
        check: 'config-bundle-dependencies-unverified',
        stage: 'validate',
      });
    }
    return {
      key: m.key,
      action: m.action,
      expectedRevisionId: m.expectedRevisionId,
      documentDigest: m.documentDigest,
      widening: m.widening,
      removesChannelRefusal: m.removesChannelRefusal,
      rollbackSourceRevisionId: null,
      targetGeneration: trustedGeneration,
      inputHash: commandInputHash,
      dependenciesDigest,
    };
  };

  try {
    return applyConfigBundleInTx({
      tx: writeSql,
      scopeKind: input.scopeKind,
      ownerId: input.ownerId,
      targetGeneration: trustedGeneration,
      expectedRevisions: input.expectedRevisions,
      manifest: input.manifest,
      files: input.files,
      bindings: input.bindings
        ? {
            credentials: input.bindings.credentials ?? {},
            principals: input.bindings.principals ?? {},
            resources: input.bindings.resources ?? {},
          }
        : undefined,
      dryRun: false,
      proposer: input.actorRef as ActorRef,
      reason: input.reason,
      requestId: input.requestId,
      requestKeyPrefix: commandRequestKey,
      commandInputHash,
      decisionIdPrefix: 'unused',
      auditEventIdPrefix: 'unused',
      publishedAt: ctx.now,
      authorizer: () => ({ allowed: true }),
      validateResultingSet: validateAndBindResultingSet,
      checkMember: (m) => grant.check(toPolicyMember(m)),
      recordMember: (m) => grant.record(ctx, toPolicyMember(m)),
      descriptors: CONFIG_KIND_DESCRIPTORS,
    });
  } catch (error) {
    rethrowAsStorageRefusal(error, 'config-bundle-apply');
  }
}

function projectBundleApplyAnswer(
  tx: StorageReadTx,
  input: BundleApplyPayload,
  source: {
    readonly written?: ConfigBundleApplyResult | undefined;
    readonly receipt?: StoredIdempotencyReceipt | null | undefined;
  }
): ConfigBundleApplyResult {
  const manifestParsed = ConfigBundleManifestV1Schema.safeParse(input.manifest);
  if (!manifestParsed.success) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Entry',
      check: 'config-bundle-replay-manifest-invalid',
      stage: 'replay',
    });
  }
  const commandRequestKey = bundleCommandRequestKey(input);
  const evidence = verifyConfigPublicationEvidenceInTx(tx, {
    operation: 'config.bundle-apply',
    scopeKind: input.scopeKind,
    ownerId: input.ownerId,
    requestId: input.requestId,
    commandRequestKey,
    commandInputHash: bundleCommandInputHash(input),
    expectedBundleKeys: expectedBundleKeyStrings(input.manifest),
    mode: source.receipt ? 'live-receipt' : 'miss',
    nowMs: Date.now(),
    expiredReceipt: null,
  });
  if (typeof evidence !== 'object') {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Entry',
      check: 'config-bundle-evidence-invalid',
      stage: 'replay',
    });
  }
  const sql = wrapReadTx(tx);
  const results: ConfigBundleMemberResult[] = [];
  for (const doc of manifestParsed.data.documents) {
    const key = ConfigEntityKeySchema.parse({
      scopeKind: input.scopeKind,
      ownerId: input.ownerId,
      kind: doc.kind,
      instanceId: doc.instanceId,
    });
    const memberRequestKey = `${commandRequestKey}:${key.kind}/${key.instanceId}`;
    const row = tx.get<{ readonly revision_id: string; readonly document_digest: string }>(
      `SELECT revision_id, document_digest FROM config_revisions
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND request_key = ?`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      memberRequestKey
    );
    if (!row) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Entry',
        check: 'config-bundle-replay-member-missing',
        stage: 'replay',
      });
    }
    const descriptor = requireDescriptor(key.kind);
    const revision = readConfigRevisionInTx(sql, descriptor, key, row.revision_id);
    if (!revision) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Entry',
        check: 'config-bundle-replay-body-missing',
        stage: 'replay',
      });
    }
    const predecessor = revision.predecessorId
      ? readConfigRevisionInTx(sql, descriptor, key, revision.predecessorId)
      : null;
    const diff = descriptor.diff({
      key,
      base: predecessor?.document ?? null,
      next: revision.document,
      remove: revision.removed,
    });
    results.push({
      key,
      revisionId: revision.revisionId,
      documentDigest: revision.documentDigest,
      horizons: diff.horizons,
      warnings: [],
    });
  }
  return {
    dryRun: false,
    scopeKind: input.scopeKind,
    ownerId: input.ownerId,
    missingBindings: [],
    results,
  };
}

function makeOrderedSingleApplySpec<TFamily extends 'core' | 'workspace' | 'user'>(
  family: TFamily,
  expectedScope: ConfigScopeKind
) {
  const readsCore = family !== 'core';
  return {
    kind: 'write' as const,
    op: `config.spine.apply.${family}`,
    families: [family] as readonly [TFamily],
    ...(readsCore ? { readsCore: true as const } : {}),
    ...(family === 'core'
      ? {
          readsOwnerOf: (input: ApplyPayload) =>
            input.expectedWorkerStorage && input.expectedWorkerStorage.length > 0
              ? ({ scope: 'nanohost' } as const)
              : null,
        }
      : {}),
    validateInput: (payload: unknown): ApplyPayload => {
      const parsed = ApplyPayloadRawSchema.parse(payload);
      if (parsed.key.scopeKind !== expectedScope) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'config-apply-scope-family-mismatch',
          stage: 'validate',
        });
      }
      if (family !== 'core' && parsed.expectedWorkerStorage !== undefined) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'config-expected-worker-storage-scope-unsupported',
          stage: 'validate',
        });
      }
      if (parsed.initialProviderKey !== undefined && family !== 'core') {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'config-initial-provider-key-not-allowed',
          stage: 'validate',
        });
      }
      return {
        ...parsed,
        caller: parseStorageCaller(parsed.caller),
      };
    },
    bindSubject: (input: ApplyPayload) => bindScopeDbKey(input.key.scopeKind, input.key.ownerId),
    authorize: (ctx: StorageReadContext, input: ApplyPayload) => {
      const grant = authorizeConfigPublicationInTx(ctx, {
        actor: input.actor,
        actorRef: input.actorRef as ActorRef,
        caller: input.caller,
        serverMode: input.serverMode,
        operation: 'config.apply',
        scopeKind: input.key.scopeKind,
        ownerId: input.key.ownerId,
        key: input.key,
        requestId: input.requestId,
      });
      return { allowed: true as const, grant };
    },
    validateOutput: (value: unknown) => value as ConfigApplyTextResult,
    receipt: {
      mode: 'required' as const,
      commandName: `config.apply.${family}`,
      keyFromInput: (input: ApplyPayload) => ({
        requestId: input.requestId,
        scope: {
          kind: 'config.apply',
          scopeKind: input.key.scopeKind,
          ownerId: input.key.ownerId,
        },
        semanticInput: canonicalSingleSemanticInput(input),
        responseKind: 'config-apply',
        responseId: singleCommandRequestKey(input),
      }),
      authorizeReplay: (
        ctx: StorageReadContext,
        input: ApplyPayload,
        existingReceipt: StoredIdempotencyReceipt | null
      ) => {
        const grant = authorizeConfigPublicationInTx(ctx, {
          actor: input.actor,
          actorRef: input.actorRef as ActorRef,
          caller: input.caller,
          serverMode: input.serverMode,
          operation: 'config.apply',
          scopeKind: input.key.scopeKind,
          ownerId: input.key.ownerId,
          key: input.key,
          requestId: input.requestId,
        });
        // On a live receipt, verify complete durable proof AFTER current authorization and BEFORE
        // generic receipt input-hash conflict disclosure (A-PRT-106, R:1665-1674).
        if (existingReceipt !== null) {
          const proof = verifyConfigPublicationEvidenceInTx(ctx.tx, {
            operation: 'config.apply',
            scopeKind: input.key.scopeKind,
            ownerId: input.key.ownerId,
            requestId: input.requestId,
            commandRequestKey: singleCommandRequestKey(input),
            commandInputHash: '',
            mode: 'live-receipt-proof',
            nowMs: Date.now(),
            expiredReceipt: null,
          });
          if (typeof proof !== 'object') {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Entry',
              check: 'config-live-receipt-proof-incomplete',
              stage: 'replay',
            });
          }
        }
        return { allowed: true as const, grant };
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: ApplyPayload,
        expiredReceipt: StoredIdempotencyReceipt | null,
        nowMs: number
      ): EarlierRequest =>
        verifyConfigPublicationEvidenceInTx(tx, {
          operation: 'config.apply',
          scopeKind: input.key.scopeKind,
          ownerId: input.key.ownerId,
          requestId: input.requestId,
          commandRequestKey: singleCommandRequestKey(input),
          commandInputHash: singleCommandInputHash(input),
          expectedSingleKey: input.key,
          mode: 'miss',
          nowMs,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, input: ApplyPayload) => singleCommandRequestKey(input),
      key: (output: ConfigApplyTextResult, input: ApplyPayload) =>
        output.revision.key.scopeKind === input.key.scopeKind &&
        output.revision.key.ownerId === input.key.ownerId &&
        output.revision.key.kind === input.key.kind &&
        output.revision.key.instanceId === input.key.instanceId
          ? singleCommandRequestKey(input)
          : null,
      project: projectSingleApplyAnswer,
    },
    handler: (
      ctx: StorageWriteContext,
      input: ApplyPayload,
      grant: ConfigPublicationGrant
    ): ConfigApplyTextResult => executeOrderedSingleApply(ctx, input, grant),
    beforeCommit: (
      _ctx: StorageReadContext,
      _input: ApplyPayload,
      grant: ConfigPublicationGrant
    ) => {
      grant.beforeCommit();
    },
  };
}

function extractBundleMemberKeys(input: BundleApplyPayload): readonly ConfigEntityKey[] {
  const parsed = ConfigBundleManifestV1Schema.safeParse(input.manifest);
  if (!parsed.success) return [];
  return parsed.data.documents.map((doc) => ({
    scopeKind: input.scopeKind,
    ownerId: input.ownerId,
    kind: doc.kind,
    instanceId: doc.instanceId,
  }));
}

function collectBundleReplayMemberKeysInTx(
  tx: StorageReadTx,
  input: BundleApplyPayload
): readonly ConfigEntityKey[] {
  const keys = new Map<string, ConfigEntityKey>();
  for (const key of extractBundleMemberKeys(input)) {
    keys.set(`${key.kind}/${key.instanceId}`, key);
  }
  if (hasConfigTables(tx)) {
    const prefix = `${bundleCommandRequestKey(input)}:`;
    const rows = tx.all<{ readonly kind: string; readonly instance_id: string }>(
      `SELECT DISTINCT kind, instance_id
       FROM config_revisions
       WHERE scope_kind = ? AND owner_id = ? AND substr(request_key, 1, ?) = ?`,
      input.scopeKind,
      input.ownerId,
      prefix.length,
      prefix
    );
    for (const row of rows) {
      const parsed = parseStoredConfigKey(
        {
          scopeKind: input.scopeKind,
          ownerId: input.ownerId,
          kind: row.kind,
          instanceId: row.instance_id,
        },
        input
      );
      if (parsed) {
        keys.set(`${parsed.kind}/${parsed.instanceId}`, parsed);
      }
    }
  }
  return [...keys.values()];
}

function makeOrderedBundleApplySpec<TFamily extends 'core' | 'workspace' | 'user'>(
  family: TFamily,
  expectedScope: ConfigScopeKind
) {
  const readsCore = family !== 'core';
  return {
    kind: 'write' as const,
    op: `config.spine.bundle-apply.${family}`,
    families: [family] as readonly [TFamily],
    ...(readsCore ? { readsCore: true as const } : {}),
    validateInput: (payload: unknown): BundleApplyPayload => {
      const parsed = BundleApplyPayloadRawSchema.parse(payload);
      if (parsed.scopeKind !== expectedScope) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'config-bundle-scope-family-mismatch',
          stage: 'validate',
        });
      }
      return {
        ...parsed,
        caller: parseStorageCaller(parsed.caller),
      };
    },
    bindSubject: (input: BundleApplyPayload) => bindScopeDbKey(input.scopeKind, input.ownerId),
    authorize: (ctx: StorageReadContext, input: BundleApplyPayload) => {
      const grant = authorizeConfigPublicationInTx(ctx, {
        actor: input.actor,
        actorRef: input.actorRef as ActorRef,
        caller: input.caller,
        serverMode: input.serverMode,
        operation: 'config.bundle-apply',
        scopeKind: input.scopeKind,
        ownerId: input.ownerId,
        key: null,
        memberKeys: collectBundleReplayMemberKeysInTx(ctx.tx, input),
        requestId: input.requestId,
      });
      return { allowed: true as const, grant };
    },
    validateOutput: (value: unknown) => value as ConfigBundleApplyResult,
    receipt: {
      mode: 'required' as const,
      commandName: `config.bundle-apply.${family}`,
      keyFromInput: (input: BundleApplyPayload) => ({
        requestId: input.requestId,
        scope: {
          kind: 'config.bundle-apply',
          scopeKind: input.scopeKind,
          ownerId: input.ownerId,
        },
        semanticInput: canonicalBundleSemanticInput(input),
        responseKind: 'config-bundle-apply',
        responseId: bundleCommandRequestKey(input),
      }),
      authorizeReplay: (
        ctx: StorageReadContext,
        input: BundleApplyPayload,
        existingReceipt: StoredIdempotencyReceipt | null
      ) => {
        const grant = authorizeConfigPublicationInTx(ctx, {
          actor: input.actor,
          actorRef: input.actorRef as ActorRef,
          caller: input.caller,
          serverMode: input.serverMode,
          operation: 'config.bundle-apply',
          scopeKind: input.scopeKind,
          ownerId: input.ownerId,
          key: null,
          memberKeys: collectBundleReplayMemberKeysInTx(ctx.tx, input),
          requestId: input.requestId,
        });
        // On a live receipt, verify complete durable proof AFTER current authorization and BEFORE
        // generic receipt input-hash conflict disclosure (A-PRT-106, R:1665-1674).
        if (existingReceipt !== null) {
          const proof = verifyConfigPublicationEvidenceInTx(ctx.tx, {
            operation: 'config.bundle-apply',
            scopeKind: input.scopeKind,
            ownerId: input.ownerId,
            requestId: input.requestId,
            commandRequestKey: bundleCommandRequestKey(input),
            commandInputHash: '',
            mode: 'live-receipt-proof',
            nowMs: Date.now(),
            expiredReceipt: null,
          });
          if (typeof proof !== 'object') {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Entry',
              check: 'config-live-receipt-proof-incomplete',
              stage: 'replay',
            });
          }
        }
        return { allowed: true as const, grant };
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: BundleApplyPayload,
        expiredReceipt: StoredIdempotencyReceipt | null,
        nowMs: number
      ): EarlierRequest =>
        verifyConfigPublicationEvidenceInTx(tx, {
          operation: 'config.bundle-apply',
          scopeKind: input.scopeKind,
          ownerId: input.ownerId,
          requestId: input.requestId,
          commandRequestKey: bundleCommandRequestKey(input),
          commandInputHash: bundleCommandInputHash(input),
          expectedBundleKeys: expectedBundleKeyStrings(input.manifest),
          mode: 'miss',
          nowMs,
          expiredReceipt,
        }),
    },
    answer: {
      requested: (_ctx: StorageReadContext, input: BundleApplyPayload) =>
        bundleCommandRequestKey(input),
      key: (output: ConfigBundleApplyResult, input: BundleApplyPayload) =>
        output.scopeKind === input.scopeKind &&
        output.ownerId === input.ownerId &&
        output.results.length > 0
          ? bundleCommandRequestKey(input)
          : null,
      project: projectBundleApplyAnswer,
    },
    handler: (
      ctx: StorageWriteContext,
      input: BundleApplyPayload,
      grant: ConfigPublicationGrant
    ): ConfigBundleApplyResult => executeOrderedBundleApply(ctx, input, grant),
    beforeCommit: (
      _ctx: StorageReadContext,
      _input: BundleApplyPayload,
      grant: ConfigPublicationGrant
    ) => {
      grant.beforeCommit();
    },
  };
}

function makeReadHeadWithGenerationSpec<TFamily extends 'core' | 'workspace' | 'user'>(
  family: TFamily,
  expectedScope: ConfigScopeKind
) {
  const readsCore = family !== 'core';
  return {
    kind: 'read' as const,
    op: `config.spine.read-with-generation.${family}`,
    families: [family] as readonly [TFamily],
    ...(readsCore ? { readsCore: true as const } : {}),
    validateInput: (payload: unknown): ReadPayload => {
      const parsed = ReadPayloadSchema.parse(payload);
      if (parsed.key.scopeKind !== expectedScope) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'config-read-scope-family-mismatch',
          stage: 'validate',
        });
      }
      return parsed;
    },
    bindSubject: (input: ReadPayload) => bindScopeDbKey(input.key.scopeKind, input.key.ownerId),
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as ConfigReadHeadWithGenerationResult,
    handler: (ctx: StorageReadContext, input: ReadPayload): ConfigReadHeadWithGenerationResult => {
      const targetGeneration = readTrustedGenerationDigestInTx(
        ctx,
        input.key.scopeKind,
        input.key.ownerId
      );
      if (!hasConfigTables(ctx.tx)) {
        return { targetGeneration, currentRevisionId: null, selected: null };
      }
      const sql = wrapReadTx(ctx.tx);
      const descriptor = requireDescriptor(input.key.kind);
      const head = readConfigHeadInTx(sql, descriptor, input.key);
      const selected = input.revisionId
        ? readConfigRevisionInTx(sql, descriptor, input.key, input.revisionId)
        : head;
      let providerKeyBinding: ConfigProviderKeyBinding | undefined;
      let readSet: ConfigReadSet | undefined;
      if (!input.revisionId && selected && !selected.removed && selected.document !== null) {
        const depCheck = resolveAndValidateDependenciesInTx({
          sql,
          coreTx: family === 'core' ? ctx.tx : ctx.coreTx,
          staged: new Map(),
          key: input.key,
          nextDoc: selected.document,
          previousDoc: selected.document,
          remove: false,
        });
        readSet = {
          expectedRevision: selected.revisionId,
          targetGeneration,
          dependencies: [...depCheck.resolvedDependencies],
        };
        if (
          family === 'core' &&
          input.key.scopeKind === 'server' &&
          input.key.kind === 'provider'
        ) {
          const providerDoc = selected.document as ProviderConfigV2 | null;
          if (providerDoc?.credentialSource.kind === 'vault-key') {
            providerKeyBinding = inspectServerProviderKeyBindingInTx(
              ctx.tx,
              providerDoc.credentialSource.secretRef
            );
          }
        }
      }
      return {
        targetGeneration,
        currentRevisionId: head?.revisionId ?? null,
        selected,
        ...(providerKeyBinding ? { providerKeyBinding } : {}),
        ...(readSet ? { readSet } : {}),
      };
    },
  };
}

function makeListHeadsWithGenerationSpec<TFamily extends 'core' | 'workspace' | 'user'>(
  family: TFamily,
  expectedScope: ConfigScopeKind
) {
  const readsCore = family !== 'core';
  return {
    kind: 'read' as const,
    op: `config.spine.list-heads-with-generation.${family}`,
    families: [family] as readonly [TFamily],
    ...(readsCore ? { readsCore: true as const } : {}),
    validateInput: (payload: unknown): ListHeadsPayload => {
      const parsed = ListHeadsPayloadSchema.parse(payload);
      if (parsed.scopeKind !== expectedScope) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'config-list-scope-family-mismatch',
          stage: 'validate',
        });
      }
      return parsed;
    },
    bindSubject: (input: ListHeadsPayload) => bindScopeDbKey(input.scopeKind, input.ownerId),
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as ConfigListHeadsWithGenerationResult,
    handler: (
      ctx: StorageReadContext,
      input: ListHeadsPayload
    ): ConfigListHeadsWithGenerationResult => {
      const targetGeneration = readTrustedGenerationDigestInTx(ctx, input.scopeKind, input.ownerId);
      if (!hasConfigTables(ctx.tx)) {
        return { targetGeneration, items: [] };
      }
      return {
        targetGeneration,
        items: listConfigHeadsInTx(wrapReadTx(ctx.tx), input),
      };
    },
  };
}

function makeValidateTextSpec<TFamily extends 'core' | 'workspace' | 'user'>(
  family: TFamily,
  expectedScope: ConfigScopeKind
) {
  const readsCore = family !== 'core';
  return {
    kind: 'read' as const,
    op: `config.spine.validate.${family}`,
    families: [family] as readonly [TFamily],
    ...(readsCore ? { readsCore: true as const } : {}),
    validateInput: (payload: unknown): ValidatePayload => {
      const parsed = ValidatePayloadSchema.parse(payload);
      if (parsed.key.scopeKind !== expectedScope) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'config-validate-scope-family-mismatch',
          stage: 'validate',
        });
      }
      return parsed;
    },
    bindSubject: (input: ValidatePayload) => bindScopeDbKey(input.key.scopeKind, input.key.ownerId),
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as ConfigValidateTextResult,
    handler: (ctx: StorageReadContext, input: ValidatePayload): ConfigValidateTextResult => {
      const targetGeneration = readTrustedGenerationDigestInTx(
        ctx,
        input.key.scopeKind,
        input.key.ownerId
      );
      const descriptor = requireDescriptor(input.key.kind);
      const meta = CONFIG_KIND_METADATA[input.key.kind];
      const sql = wrapReadTx(ctx.tx);
      const current = hasConfigTables(ctx.tx)
        ? readConfigHeadInTx(sql, descriptor, input.key)
        : null;
      const errors: string[] = [];

      const currentRevId = current?.revisionId ?? null;
      if (input.expectedRevisionId !== currentRevId) {
        errors.push(
          `Expected revision ${input.expectedRevisionId ?? 'null'} does not match current head ${currentRevId ?? 'null'}.`
        );
      }

      if (input.remove) {
        if (!meta.removable) {
          errors.push(`Mandatory singleton kind "${input.key.kind}" cannot be removed.`);
        }
        const diff = descriptor.diff({
          key: input.key,
          base: current?.document ?? null,
          next: null,
          remove: true,
        });
        return {
          valid: errors.length === 0 && diff.nonLockoutOk,
          key: input.key,
          targetGeneration,
          documentDigest: null,
          warnings: [],
          horizons: diff.horizons,
          unavailableDependents: diff.unavailableDependents,
          widening: diff.widening,
          nonLockoutOk: diff.nonLockoutOk,
          errors,
        };
      }

      if (typeof input.text !== 'string') {
        return {
          valid: false,
          key: input.key,
          targetGeneration,
          documentDigest: null,
          warnings: [],
          horizons: [],
          unavailableDependents: [],
          widening: false,
          nonLockoutOk: true,
          errors: [...errors, 'Candidate configuration text is required when remove is false.'],
        };
      }

      try {
        const raw = parseStrictConfigJsonc(
          input.text,
          undefined,
          `${input.key.kind}/${input.key.instanceId}`
        );
        const parsed = descriptor.parseDocument(raw, input.key);
        const diff = descriptor.diff({
          key: input.key,
          base: current?.document ?? null,
          next: parsed.document,
          remove: false,
        });
        if (
          input.key.kind === 'workspace.settings' &&
          !input.allowChannelRefusalRemoval &&
          (current?.document as { channels?: string } | null)?.channels === 'off' &&
          (parsed.document as { channels?: string } | null)?.channels !== 'off'
        ) {
          errors.push(
            'Removing a Workspace Channel refusal requires explicit configure authority.'
          );
        }
        const documentDigest = descriptor.computeDocumentDigest(parsed.document);
        let currentReadSet: ConfigReadSet | undefined;
        let readSet: ConfigReadSet | undefined;
        let depUnavailable: readonly string[] = [];
        const singleStaged = new Map<string, StagedResultingEntry>([
          [
            `${input.key.kind}/${input.key.instanceId}`,
            {
              key: input.key,
              document: parsed.document,
              documentDigest,
              removed: false,
            },
          ],
        ]);
        try {
          if (current && !current.removed && current.document !== null) {
            const currentDepCheck = resolveAndValidateDependenciesInTx({
              sql,
              coreTx: family === 'core' ? ctx.tx : ctx.coreTx,
              staged: new Map(),
              key: input.key,
              nextDoc: current.document,
              previousDoc: current.document,
              remove: false,
            });
            currentReadSet = {
              expectedRevision: current.revisionId,
              targetGeneration,
              dependencies: [...currentDepCheck.resolvedDependencies],
            };
          }
          const depCheck = resolveAndValidateDependenciesInTx({
            sql,
            coreTx: family === 'core' ? ctx.tx : ctx.coreTx,
            staged: singleStaged,
            key: input.key,
            nextDoc: parsed.document,
            previousDoc: current?.document ?? null,
            remove: false,
          });
          depUnavailable = depCheck.unavailableDependents;
          if (current && !current.removed) {
            readSet = {
              expectedRevision: current.revisionId,
              targetGeneration,
              dependencies: [...depCheck.resolvedDependencies],
            };
          }
        } catch (depError) {
          errors.push(
            depError instanceof StorageOperationRefusalError
              ? `Dependency validation failed (${depError.diagnostic?.check ?? depError.code}).`
              : depError instanceof Error
                ? depError.message
                : String(depError)
          );
        }
        return {
          valid: errors.length === 0 && diff.nonLockoutOk,
          key: input.key,
          targetGeneration,
          documentDigest,
          warnings: parsed.warnings,
          horizons: diff.horizons,
          unavailableDependents: [...new Set([...diff.unavailableDependents, ...depUnavailable])],
          widening: diff.widening,
          nonLockoutOk: diff.nonLockoutOk,
          errors,
          ...(currentReadSet ? { currentReadSet } : {}),
          ...(readSet ? { readSet } : {}),
        };
      } catch (error) {
        return {
          valid: false,
          key: input.key,
          targetGeneration,
          documentDigest: null,
          warnings: [],
          horizons: [],
          unavailableDependents: [],
          widening: false,
          nonLockoutOk: true,
          errors: [...errors, error instanceof Error ? error.message : String(error)],
        };
      }
    },
  };
}

function makeReadGenerationSpec<TFamily extends 'core' | 'workspace' | 'user'>(
  family: TFamily,
  expectedScope: ConfigScopeKind
) {
  const readsCore = family !== 'core';
  return {
    kind: 'read' as const,
    op: `config.spine.read-generation.${family}`,
    families: [family] as readonly [TFamily],
    ...(readsCore ? { readsCore: true as const } : {}),
    validateInput: (payload: unknown): ReadGenerationPayload => {
      const parsed = ReadGenerationPayloadSchema.parse(payload);
      if (parsed.scopeKind !== expectedScope) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'config-generation-scope-family-mismatch',
          stage: 'validate',
        });
      }
      return parsed;
    },
    bindSubject: (input: ReadGenerationPayload) => bindScopeDbKey(input.scopeKind, input.ownerId),
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as ConfigGenerationContextResult,
    handler: (
      ctx: StorageReadContext,
      input: ReadGenerationPayload
    ): ConfigGenerationContextResult => ({
      targetGeneration: readTrustedGenerationDigestInTx(ctx, input.scopeKind, input.ownerId),
    }),
  };
}

/**
 * Sealed off-Main Storage Worker operations for the S2 unified SQLite configuration spine
 * (`config_heads` / `config_revisions` across `core`, `workspace`, and `user` databases).
 */
export const configStorageOperations = defineOwnerStorageOperations('Entry', {
  readWorkspaceIdentity: {
    kind: 'read',
    op: 'config.spine.read-workspace-identity',
    families: ['workspace'],
    validateInput: (payload: unknown): ReadWorkspaceIdentityPayload =>
      ReadWorkspaceIdentityPayloadSchema.parse(payload),
    bindSubject: (input: ReadWorkspaceIdentityPayload) =>
      bindScopeDbKey('workspace', input.workspaceId),
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as WorkspaceIdentityFromStorage | null,
    handler: (ctx, input: ReadWorkspaceIdentityPayload): WorkspaceIdentityFromStorage | null => {
      try {
        return readWorkspaceIdentityInTx(ctx.tx, input.workspaceId);
      } catch (err) {
        if (err instanceof OperationError && err.code === 'recovery_required') {
          throw new StorageOperationRefusalError(
            'recovery_required',
            { owner: 'Entry', check: 'workspace-identity-read', stage: 'execute' },
            { cause: err }
          );
        }
        throw err;
      }
    },
  },

  readGenerationCore: makeReadGenerationSpec('core', 'server'),
  readGenerationWorkspace: makeReadGenerationSpec('workspace', 'workspace'),
  readGenerationUser: makeReadGenerationSpec('user', 'user'),

  readHeadOrRevisionWithGenerationCore: makeReadHeadWithGenerationSpec('core', 'server'),
  readHeadOrRevisionWithGenerationWorkspace: makeReadHeadWithGenerationSpec(
    'workspace',
    'workspace'
  ),
  readHeadOrRevisionWithGenerationUser: makeReadHeadWithGenerationSpec('user', 'user'),

  listHeadsWithGenerationCore: makeListHeadsWithGenerationSpec('core', 'server'),
  listHeadsWithGenerationWorkspace: makeListHeadsWithGenerationSpec('workspace', 'workspace'),
  listHeadsWithGenerationUser: makeListHeadsWithGenerationSpec('user', 'user'),

  readHeadOrRevision: {
    kind: 'read',
    op: 'config.spine.read',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): ReadPayload => ReadPayloadSchema.parse(payload),
    bindSubject: (input: ReadPayload) => bindScopeDbKey(input.key.scopeKind, input.key.ownerId),
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as ConfigReadHeadResult,
    handler: (ctx, input: ReadPayload): ConfigReadHeadResult => {
      if (!hasConfigTables(ctx.tx)) {
        return { currentRevisionId: null, selected: null };
      }
      const sql = wrapReadTx(ctx.tx);
      const descriptor = requireDescriptor(input.key.kind);
      const head = readConfigHeadInTx(sql, descriptor, input.key);
      const selected = input.revisionId
        ? readConfigRevisionInTx(sql, descriptor, input.key, input.revisionId)
        : head;
      return {
        currentRevisionId: head?.revisionId ?? null,
        selected,
      };
    },
  },

  listHeads: {
    kind: 'read',
    op: 'config.spine.list-heads',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): ListHeadsPayload => ListHeadsPayloadSchema.parse(payload),
    bindSubject: (input: ListHeadsPayload) => bindScopeDbKey(input.scopeKind, input.ownerId),
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as readonly RawRevisionRow[],
    handler: (ctx, input: ListHeadsPayload): readonly RawRevisionRow[] => {
      if (!hasConfigTables(ctx.tx)) return [];
      return listConfigHeadsInTx(wrapReadTx(ctx.tx), input);
    },
  },

  listRevisions: {
    kind: 'read',
    op: 'config.spine.list-revisions',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): ListRevisionsPayload =>
      ListRevisionsPayloadSchema.parse(payload),
    bindSubject: (input: ListRevisionsPayload) =>
      bindScopeDbKey(input.key.scopeKind, input.key.ownerId),
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as ConfigListRevisionsResult,
    handler: (ctx, input: ListRevisionsPayload): ConfigListRevisionsResult => {
      if (!hasConfigTables(ctx.tx)) {
        return { currentRevisionId: null, items: [], more: false };
      }
      const sql = wrapReadTx(ctx.tx);
      const descriptor = requireDescriptor(input.key.kind);
      const head = readConfigHeadInTx(sql, descriptor, input.key);
      const page = listConfigRevisionsInTx(sql, descriptor, input.key, {
        afterPublishedAt: input.afterPublishedAt,
        afterRevisionId: input.afterRevisionId,
        limit: input.limit,
      });
      return {
        currentRevisionId: head?.revisionId ?? null,
        items: page.items,
        more: page.more,
      };
    },
  },

  exportText: {
    kind: 'read',
    op: 'config.spine.export',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): ExportPayload => ExportPayloadSchema.parse(payload),
    bindSubject: (input: ExportPayload) => bindScopeDbKey(input.key.scopeKind, input.key.ownerId),
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as ConfigExportTextResult,
    handler: (ctx, input: ExportPayload): ConfigExportTextResult => {
      if (!hasConfigTables(ctx.tx)) {
        throw new StorageOperationRefusalError('not_found', {
          owner: 'Entry',
          check: 'config-export-tables-missing',
          stage: 'execute',
        });
      }
      const sql = wrapReadTx(ctx.tx);
      const descriptor = requireDescriptor(input.key.kind);
      const head = readConfigHeadInTx(sql, descriptor, input.key);
      const selected = input.revisionId
        ? readConfigRevisionInTx(sql, descriptor, input.key, input.revisionId)
        : head;
      if (!selected || selected.removed || !selected.document) {
        throw new StorageOperationRefusalError('not_found', {
          owner: 'Entry',
          check: 'config-export-revision-absent',
          stage: 'execute',
        });
      }
      return {
        currentRevisionId: head?.revisionId ?? null,
        revisionId: selected.revisionId,
        documentDigest: selected.documentDigest,
        documentVersion: selected.documentVersion,
        text: descriptor.formatExportText(selected.document),
      };
    },
  },

  validateTextCore: makeValidateTextSpec('core', 'server'),
  validateTextWorkspace: makeValidateTextSpec('workspace', 'workspace'),
  validateTextUser: makeValidateTextSpec('user', 'user'),

  applyTextCore: makeOrderedSingleApplySpec('core', 'server'),
  applyTextWorkspace: makeOrderedSingleApplySpec('workspace', 'workspace'),
  applyTextUser: makeOrderedSingleApplySpec('user', 'user'),

  applyWorkerMaintenanceAgentCore: {
    kind: 'write' as const,
    op: 'config.spine.apply-worker-maintenance-agent',
    families: ['core'] as const,
    validateInput: (payload: unknown): ApplyWorkerMaintenanceAgentPayload =>
      ApplyWorkerMaintenanceAgentPayloadSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, input: ApplyWorkerMaintenanceAgentPayload) => ({
      allowed: true as const,
      grant: authorizeWorkerMaintenancePublicationInTx(ctx, {
        agentId: input.agentId,
        requestId: input.requestId,
        targetGeneration: input.targetGeneration,
        expectedRevisionId: input.expectedRevisionId,
        grant: input.grant,
      }),
    }),
    validateOutput: (value: unknown) => value as ConfigApplyTextResult,
    receipt: {
      mode: 'required' as const,
      commandName: 'config.apply.core',
      keyFromInput: (input: ApplyWorkerMaintenanceAgentPayload) => {
        const ordered = workerMaintenanceToOrderedInput(input);
        return {
          requestId: input.requestId,
          scope: {
            kind: 'config.apply',
            scopeKind: 'server' as const,
            ownerId: 'server',
          },
          semanticInput: canonicalSingleSemanticInput(ordered),
          responseKind: 'config-apply',
          responseId: singleCommandRequestKey(ordered),
        };
      },
      authorizeReplay: (
        ctx: StorageReadContext,
        input: ApplyWorkerMaintenanceAgentPayload,
        existingReceipt: StoredIdempotencyReceipt | null
      ) => {
        const ordered = workerMaintenanceToOrderedInput(input);
        const grant = authorizeWorkerMaintenancePublicationInTx(
          ctx,
          {
            agentId: input.agentId,
            requestId: input.requestId,
            targetGeneration: input.targetGeneration,
            expectedRevisionId: input.expectedRevisionId,
            grant: input.grant,
          },
          { allowStaleGeneration: existingReceipt !== null }
        );
        if (existingReceipt !== null) {
          const proof = verifyConfigPublicationEvidenceInTx(ctx.tx, {
            operation: 'config.apply',
            scopeKind: 'server',
            ownerId: 'server',
            requestId: input.requestId,
            commandRequestKey: singleCommandRequestKey(ordered),
            commandInputHash: '',
            mode: 'live-receipt-proof',
            nowMs: Date.now(),
            expiredReceipt: null,
          });
          if (typeof proof !== 'object') {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Entry',
              check: 'config-live-receipt-proof-incomplete',
              stage: 'replay',
            });
          }
        }
        return { allowed: true as const, grant };
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: ApplyWorkerMaintenanceAgentPayload,
        expiredReceipt: StoredIdempotencyReceipt | null,
        nowMs: number
      ): EarlierRequest => {
        const ordered = workerMaintenanceToOrderedInput(input);
        return verifyConfigPublicationEvidenceInTx(tx, {
          operation: 'config.apply',
          scopeKind: 'server',
          ownerId: 'server',
          requestId: input.requestId,
          commandRequestKey: singleCommandRequestKey(ordered),
          commandInputHash: singleCommandInputHash(ordered),
          expectedSingleKey: ordered.key,
          mode: 'miss',
          nowMs,
          expiredReceipt,
        });
      },
    },
    answer: {
      requested: (_ctx: StorageReadContext, input: ApplyWorkerMaintenanceAgentPayload) =>
        singleCommandRequestKey(workerMaintenanceToOrderedInput(input)),
      key: (output: ConfigApplyTextResult, input: ApplyWorkerMaintenanceAgentPayload) =>
        output.revision.key.scopeKind === 'server' &&
        output.revision.key.ownerId === 'server' &&
        output.revision.key.kind === 'agent' &&
        output.revision.key.instanceId === input.agentId
          ? singleCommandRequestKey(workerMaintenanceToOrderedInput(input))
          : null,
      project: (
        tx: StorageReadTx,
        input: ApplyWorkerMaintenanceAgentPayload,
        source: {
          readonly written?: ConfigApplyTextResult | undefined;
          readonly receipt?: StoredIdempotencyReceipt | null | undefined;
        }
      ) => projectSingleApplyAnswer(tx, workerMaintenanceToOrderedInput(input), source),
    },
    handler: (
      ctx: StorageWriteContext,
      input: ApplyWorkerMaintenanceAgentPayload,
      grant: ConfigPublicationGrant
    ): ConfigApplyTextResult => {
      requireConfigTablesInWriteTx(ctx.readTx);
      const ordered = workerMaintenanceToOrderedInput(input);
      const sql = wrapReadTx(ctx.readTx);
      const head = readConfigHeadInTx(sql, agentKindDescriptor, ordered.key);
      if (!head || head.removed || !head.document || head.revisionId !== input.expectedRevisionId) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Entry',
          check: 'worker-maintenance-agent-head-stale',
          stage: 'validate',
        });
      }
      let nextAgent: AgentConfigV2;
      try {
        const raw = parseStrictConfigJsonc(
          input.text,
          undefined,
          `${ordered.key.kind}/${ordered.key.instanceId}`
        );
        nextAgent = agentKindDescriptor.parseDocument(raw, ordered.key).document;
      } catch (error) {
        rethrowAsStorageRefusal(error, 'worker-maintenance-agent-invalid');
      }
      const expectedImage = {
        kind: 'reference' as const,
        pullPolicy: 'never' as const,
        ref: input.targetImageDigest,
      };
      const expectedNext: AgentConfigV2 = {
        ...head.document,
        runtime: {
          ...head.document.runtime,
          image: expectedImage,
        },
      };
      if (!isDeepStrictEqual(nextAgent, expectedNext)) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'worker-maintenance-agent-image-only',
          stage: 'validate',
        });
      }
      return executeOrderedSingleApply(ctx, ordered, grant);
    },
    beforeCommit: (
      _ctx: StorageReadContext,
      _input: ApplyWorkerMaintenanceAgentPayload,
      grant: ConfigPublicationGrant
    ) => {
      grant.beforeCommit();
    },
  },

  applyInitialBrowserOriginCore: {
    kind: 'write' as const,
    op: 'config.spine.apply-initial-browser-origin',
    families: ['core'] as const,
    validateInput: (payload: unknown): ApplyInitialBrowserOriginPayload => {
      const parsed = ApplyInitialBrowserOriginPayloadSchema.parse(payload);
      if (parseInitialBrowserOrigin(parsed.origin) === null) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'initial-browser-origin-invalid',
          stage: 'validate',
        });
      }
      return parsed;
    },
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, input: ApplyInitialBrowserOriginPayload) => {
      const grant = authorizeInitialBrowserOriginOperatorInTx(ctx, {
        requestId: input.requestId,
        origin: input.origin,
      });
      return { allowed: true as const, grant };
    },
    validateOutput: (value: unknown) => value as InitialBrowserOriginApplyResult,
    receipt: {
      mode: 'required' as const,
      commandName: 'config.apply.initial-browser-origin',
      keyFromInput: (input: ApplyInitialBrowserOriginPayload) => ({
        requestId: input.requestId,
        scope: {
          kind: 'config.apply',
          scopeKind: INITIAL_BROWSER_ORIGIN_KEY.scopeKind,
          ownerId: INITIAL_BROWSER_ORIGIN_KEY.ownerId,
        },
        semanticInput: canonicalInitialBrowserOriginSemanticInput(input),
        responseKind: 'config-apply',
        responseId: initialBrowserOriginRequestKey(input.requestId),
      }),
      authorizeReplay: (
        ctx: StorageReadContext,
        input: ApplyInitialBrowserOriginPayload,
        existingReceipt: StoredIdempotencyReceipt | null
      ) => {
        const grant = authorizeInitialBrowserOriginOperatorInTx(ctx, {
          requestId: input.requestId,
          origin: input.origin,
        });
        if (existingReceipt !== null) {
          const commandRequestKey = initialBrowserOriginRequestKey(input.requestId);
          const proof = verifyConfigPublicationEvidenceInTx(ctx.tx, {
            operation: 'config.apply',
            scopeKind: INITIAL_BROWSER_ORIGIN_KEY.scopeKind,
            ownerId: INITIAL_BROWSER_ORIGIN_KEY.ownerId,
            requestId: input.requestId,
            commandRequestKey,
            commandInputHash: '',
            mode: 'live-receipt-proof',
            nowMs: Date.now(),
            expiredReceipt: null,
          });
          if (
            typeof proof !== 'object' ||
            verifyCommittedInitialBrowserOriginRevisionInTx(ctx.tx, { commandRequestKey }) === null
          ) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Entry',
              check: 'config-live-receipt-proof-incomplete',
              stage: 'replay',
            });
          }
        }
        return { allowed: true as const, grant };
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: ApplyInitialBrowserOriginPayload,
        expiredReceipt: StoredIdempotencyReceipt | null,
        nowMs: number
      ): EarlierRequest => {
        const commandRequestKey = initialBrowserOriginRequestKey(input.requestId);
        const result = verifyConfigPublicationEvidenceInTx(tx, {
          operation: 'config.apply',
          scopeKind: INITIAL_BROWSER_ORIGIN_KEY.scopeKind,
          ownerId: INITIAL_BROWSER_ORIGIN_KEY.ownerId,
          requestId: input.requestId,
          commandRequestKey,
          commandInputHash: initialBrowserOriginCommandInputHash(input),
          expectedSingleKey: INITIAL_BROWSER_ORIGIN_KEY,
          mode: 'miss',
          nowMs,
          expiredReceipt,
        });
        if (
          (result === 'key-used' || typeof result === 'object') &&
          verifyCommittedInitialBrowserOriginRevisionInTx(tx, { commandRequestKey }) === null
        ) {
          return 'unknown';
        }
        return result;
      },
    },
    answer: {
      requested: (_ctx: StorageReadContext, input: ApplyInitialBrowserOriginPayload) =>
        initialBrowserOriginRequestKey(input.requestId),
      key: (output: InitialBrowserOriginApplyResult, input: ApplyInitialBrowserOriginPayload) =>
        output.revision.key.scopeKind === INITIAL_BROWSER_ORIGIN_KEY.scopeKind &&
        output.revision.key.ownerId === INITIAL_BROWSER_ORIGIN_KEY.ownerId &&
        output.revision.key.kind === INITIAL_BROWSER_ORIGIN_KEY.kind &&
        output.revision.key.instanceId === INITIAL_BROWSER_ORIGIN_KEY.instanceId
          ? initialBrowserOriginRequestKey(input.requestId)
          : null,
      project: (
        tx: StorageReadTx,
        input: ApplyInitialBrowserOriginPayload,
        source: {
          readonly written?: InitialBrowserOriginApplyResult | undefined;
          readonly receipt?: StoredIdempotencyReceipt | null | undefined;
        }
      ) => projectInitialBrowserOriginAnswer(tx, input, source),
    },
    handler: (
      ctx: StorageWriteContext,
      input: ApplyInitialBrowserOriginPayload,
      grant: ConfigPublicationGrant
    ): InitialBrowserOriginApplyResult => {
      requireConfigTablesInWriteTx(ctx.readTx);
      const currentHead = readConfigHeadInTx(
        wrapReadTx(ctx.readTx),
        serverRuntimeKindDescriptor,
        INITIAL_BROWSER_ORIGIN_KEY
      );
      if (!currentHead || currentHead.removed || !currentHead.document) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Entry',
          check: 'initial-browser-origin-head-missing',
          stage: 'validate',
        });
      }
      const currentDoc = currentHead.document as ServerRuntimeConfigV1;
      const previousOrigin = currentDoc.server?.publicBaseUrl ?? null;
      const trustedGeneration = readTrustedGenerationDigestInTx(ctx, 'server', 'server');
      const nextText =
        input.text ??
        serverRuntimeKindDescriptor.formatExportText(
          serverRuntimeKindDescriptor.parseDocument(
            {
              ...currentDoc,
              server: {
                ...(currentDoc.server ?? {}),
                publicBaseUrl: input.origin,
              },
            },
            INITIAL_BROWSER_ORIGIN_KEY
          ).document
        );
      const ordered: OrderedSingleApplyInput = {
        actorRef: INITIAL_BROWSER_ORIGIN_OPERATOR_ACTOR,
        requestId: input.requestId,
        key: INITIAL_BROWSER_ORIGIN_KEY,
        expectedRevisionId: input.expectedRevisionId ?? currentHead.revisionId,
        text: nextText,
        remove: false,
        reason: INITIAL_BROWSER_ORIGIN_REASON,
        targetGeneration: input.targetGeneration ?? trustedGeneration,
        rollbackSourceRevisionId: null,
        approvedCandidateId: null,
      };
      const published = executeOrderedSingleApply(ctx, ordered, grant, {
        commandInputHashOverride: initialBrowserOriginCommandInputHash(input),
      });
      return {
        ...published,
        previousOrigin,
      };
    },
    beforeCommit: (
      _ctx: StorageReadContext,
      _input: ApplyInitialBrowserOriginPayload,
      grant: ConfigPublicationGrant
    ) => {
      grant.beforeCommit();
    },
  },

  bundleExport: {
    kind: 'read',
    op: 'config.spine.bundle-export',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): BundleExportPayload =>
      BundleExportPayloadSchema.parse(payload),
    bindSubject: (input: BundleExportPayload) => bindScopeDbKey(input.scopeKind, input.ownerId),
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as ExportedConfigBundle,
    handler: (ctx, input: BundleExportPayload): ExportedConfigBundle => {
      if (!hasConfigTables(ctx.tx)) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Entry',
          check: 'config-bundle-export-tables-missing',
          stage: 'validate',
        });
      }
      try {
        return exportConfigBundleInTx({
          tx: wrapReadTx(ctx.tx),
          scopeKind: input.scopeKind,
          ownerId: input.ownerId,
          keys: input.keys,
          descriptors: CONFIG_KIND_DESCRIPTORS,
        });
      } catch (error) {
        rethrowAsStorageRefusal(error, 'config-bundle-export');
      }
    },
  },

  bundleApplyDryRun: {
    kind: 'read',
    op: 'config.spine.bundle-apply-dry-run',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): BundleDryRunPayload =>
      BundleDryRunPayloadSchema.parse(payload),
    bindSubject: (input: BundleDryRunPayload) => bindScopeDbKey(input.scopeKind, input.ownerId),
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as ConfigBundleApplyResult,
    handler: (ctx, input: BundleDryRunPayload): ConfigBundleApplyResult => {
      const sql = wrapReadTx(ctx.tx);
      const effectiveTx: ConfigSqlHandle = hasConfigTables(ctx.tx)
        ? sql
        : { get: () => undefined, all: () => [], run: sql.run };
      try {
        return applyConfigBundleInTx({
          tx: effectiveTx,
          scopeKind: input.scopeKind,
          ownerId: input.ownerId,
          targetGeneration: input.targetGeneration,
          expectedRevisions: input.expectedRevisions,
          manifest: input.manifest,
          files: input.files,
          bindings: input.bindings
            ? {
                credentials: input.bindings.credentials ?? {},
                principals: input.bindings.principals ?? {},
                resources: input.bindings.resources ?? {},
              }
            : undefined,
          dryRun: true,
          proposer: input.proposer as ActorRef,
          reason: input.reason,
          requestId: input.requestId,
          decisionIdPrefix: 'dry-run',
          auditEventIdPrefix: 'dry-run',
          publishedAt: new Date().toISOString(),
          authorizer: () => ({ allowed: true }),
          descriptors: CONFIG_KIND_DESCRIPTORS,
        });
      } catch (error) {
        rethrowAsStorageRefusal(error, 'config-bundle-dry-run');
      }
    },
  },

  bundleApplyCore: makeOrderedBundleApplySpec('core', 'server'),
  bundleApplyWorkspace: makeOrderedBundleApplySpec('workspace', 'workspace'),
  bundleApplyUser: makeOrderedBundleApplySpec('user', 'user'),

  recordTurnConfigRefs: {
    kind: 'write',
    op: 'config.spine.record-turn-refs',
    families: ['workspace'],
    validateInput: (payload: unknown): RecordTurnRefsPayload =>
      RecordTurnRefsPayloadSchema.parse(payload),
    bindSubject: (input: RecordTurnRefsPayload) => `workspace:${input.workspaceId}`,
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as { readonly count: number },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, input: RecordTurnRefsPayload): { readonly count: number } => {
      requireConfigTablesInWriteTx(ctx.readTx);
      const sql = wrapWriteTx(ctx.tx);
      recordTurnConfigRefsInTx(sql, input.turnId, input.refs);
      return { count: input.refs.length };
    },
  },

  readTurnConfigRefs: {
    kind: 'read',
    op: 'config.spine.read-turn-refs',
    families: ['workspace'],
    validateInput: (payload: unknown): ReadTurnRefsPayload =>
      ReadTurnRefsPayloadSchema.parse(payload),
    bindSubject: (input: ReadTurnRefsPayload) => `workspace:${input.workspaceId}`,
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as ReturnType<typeof readTurnConfigRefsInTx>,
    handler: (ctx, input: ReadTurnRefsPayload) => {
      const hasTable =
        ctx.tx.get<{ readonly ok: number }>(
          `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'turn_config_refs'`
        )?.ok === 1;
      if (!hasTable) return [];
      return readTurnConfigRefsInTx(wrapReadTx(ctx.tx), input.turnId);
    },
  },
});
