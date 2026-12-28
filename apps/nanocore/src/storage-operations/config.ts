import {
  CONFIG_KIND_METADATA,
  ConfigBundleManifestV1Schema,
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigKindId,
  ConfigKindIdSchema,
  type ConfigScopeKind,
  ConfigScopeKindSchema,
} from '@openkit/config-schema';
import { type ActorRef, RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import { supplyCatalogKindDescriptor } from '../catalog/supply-catalog-sql.js';
import {
  applyConfigBundleInTx,
  type ConfigBundleApplyResult,
  type ConfigBundleMemberResult,
  type ExportedConfigBundle,
  exportConfigBundleInTx,
} from '../config/config-bundle.js';
import {
  type AnyConfigKindDescriptor,
  STANDARD_CONFIG_KIND_DESCRIPTORS,
} from '../config/config-kind-descriptors.js';
import {
  type ConfigExtensionWarning,
  type ConfigFieldHorizon,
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
  type ConfigPublicationGrant,
  type ConfigPublicationMember,
} from '../policy/config-publication-authority.js';
import { StoragePolicyActorSchema } from '../policy/policy-storage.js';
import {
  ANSWERS_NO_RECORD,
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

/**
 * Local descriptor map assembled directly from `config-kind-descriptors.ts` and
 * `supply-catalog-sql.ts` so `storage-operations/config.ts` stays cycle-free (no `config-service.ts` edge).
 */
const CONFIG_KIND_DESCRIPTORS: ReadonlyMap<ConfigKindId, AnyConfigKindDescriptor> = new Map<
  ConfigKindId,
  AnyConfigKindDescriptor
>([
  ...STANDARD_CONFIG_KIND_DESCRIPTORS,
  ['supply.catalog', supplyCatalogKindDescriptor as AnyConfigKindDescriptor],
]);

const ActorRefPayloadSchema = z
  .object({
    kind: z.enum(['user', 'agent', 'system', 'integration', 'automation']),
    id: z.string().min(1),
    responsibleUserId: z.string().nullable().optional(),
  })
  .strict();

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
}

export interface ConfigGenerationContextResult {
  readonly targetGeneration: string;
}

export interface ConfigApplyTextResult {
  readonly revision: ConfigStoredRevision<unknown>;
  readonly horizons: readonly ConfigFieldHorizon[];
  readonly warnings: readonly ConfigExtensionWarning[];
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

type BundleApplyPayload = Omit<z.infer<typeof BundleApplyPayloadRawSchema>, 'caller'> & {
  readonly caller: StorageCaller;
};

function canonicalSingleSemanticInput(input: ApplyPayload) {
  return {
    operation: 'config.apply' as const,
    actor: input.actorRef,
    scopeKind: input.key.scopeKind,
    ownerId: input.key.ownerId,
    key: input.key,
    expectedRevisionId: input.expectedRevisionId,
    remove: input.remove,
    text: input.text,
    reason: input.reason,
    targetGeneration: input.targetGeneration,
    rollbackSourceRevisionId: input.rollbackSourceRevisionId ?? null,
    approvedCandidateId: input.approvedCandidateId ?? null,
  };
}

function singleCommandRequestKey(input: ApplyPayload): string {
  return `config.apply:${input.key.scopeKind}:${input.key.ownerId}:${input.requestId}`;
}

function singleCommandInputHash(input: ApplyPayload): string {
  return policyDigest(['openkit.config-apply.command.v1', canonicalSingleSemanticInput(input)]);
}

function canonicalBundleSemanticInput(input: BundleApplyPayload) {
  return {
    operation: 'config.bundle-apply' as const,
    actor: input.actorRef,
    scopeKind: input.scopeKind,
    ownerId: input.ownerId,
    targetGeneration: input.targetGeneration,
    expectedRevisions: Object.fromEntries(
      Object.entries(input.expectedRevisions).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    ),
    manifest: input.manifest,
    files: Object.fromEntries(
      Object.entries(input.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    ),
    bindings: {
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
    },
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

interface StoredRevisionEvidenceRow {
  readonly scope_kind: ConfigScopeKind;
  readonly owner_id: string;
  readonly kind: ConfigKindId;
  readonly instance_id: string;
  readonly revision_id: string;
  readonly document_digest: string;
  readonly decision_id: string | null;
  readonly audit_event_id: string;
  readonly request_key: string | null;
  readonly input_hash: string | null;
}

/**
 * Verifies durable reciprocal evidence (`config_revisions` <-> `permission_decisions` <-> `audit_events`)
 * for one prior single or bundle publication command (used on BOTH active replay and post-pruning lookup).
 */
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
  }
): EarlierRequest {
  if (!hasConfigTables(tx)) return 'never-happened';
  const rows =
    args.operation === 'config.apply'
      ? tx.all<StoredRevisionEvidenceRow>(
          `SELECT scope_kind, owner_id, kind, instance_id, revision_id, document_digest,
                  decision_id, audit_event_id, request_key, input_hash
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
            `SELECT scope_kind, owner_id, kind, instance_id, revision_id, document_digest,
                    decision_id, audit_event_id, request_key, input_hash
             FROM config_revisions
             WHERE scope_kind = ? AND owner_id = ? AND substr(request_key, 1, ?) = ?
             ORDER BY request_key ASC`,
            args.scopeKind,
            args.ownerId,
            prefix.length,
            prefix
          );
        })();

  if (rows.length === 0) return 'never-happened';

  for (const row of rows) {
    if (row.input_hash !== args.commandInputHash) {
      return 'key-used';
    }
  }

  if (args.operation === 'config.apply') {
    if (
      rows.length !== 1 ||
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

  const expectedWorkspaceId = args.scopeKind === 'workspace' ? args.ownerId : null;
  for (const row of rows) {
    if (!row.decision_id || !row.audit_event_id) {
      return 'unknown';
    }
    const decision = tx.get<{
      readonly decision_id: string;
      readonly owner_scope: string;
      readonly workspace_id: string | null;
      readonly audit_event_id: string | null;
      readonly result: string;
    }>(
      `SELECT decision_id, owner_scope, workspace_id, audit_event_id, result
       FROM permission_decisions
       WHERE decision_id = ?`,
      row.decision_id
    );
    if (
      !decision ||
      decision.owner_scope !== args.scopeKind ||
      decision.workspace_id !== expectedWorkspaceId ||
      decision.audit_event_id !== row.audit_event_id ||
      decision.result !== 'allow'
    ) {
      return 'unknown';
    }
    const audit = tx.get<{
      readonly audit_event_id: string;
      readonly workspace_id: string | null;
      readonly request_id: string | null;
      readonly action: string;
      readonly outcome: string;
      readonly permission_decision_id: string | null;
    }>(
      `SELECT audit_event_id, workspace_id, request_id, action, outcome, permission_decision_id
       FROM audit_events
       WHERE audit_event_id = ?`,
      row.audit_event_id
    );
    if (
      !audit ||
      audit.workspace_id !== expectedWorkspaceId ||
      audit.request_id !== args.requestId ||
      audit.action !== args.operation ||
      audit.outcome !== 'succeeded' ||
      audit.permission_decision_id !== row.decision_id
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

function executeOrderedSingleApply(
  ctx: StorageWriteContext,
  input: ApplyPayload,
  grant: ConfigPublicationGrant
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

  const currentHead = readConfigHeadInTx(sql, descriptor, input.key);
  const currentHeadId = currentHead?.revisionId ?? null;
  if (input.expectedRevisionId !== currentHeadId) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Entry',
      check: 'config-expected-revision-stale',
      stage: 'validate',
    });
  }

  const rollbackSourceRevisionId = input.rollbackSourceRevisionId ?? null;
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

  const commandRequestKey = singleCommandRequestKey(input);
  const commandInputHash = singleCommandInputHash(input);
  const dependenciesDigest = policyDigest([
    'openkit.config-apply.dependencies.v1',
    trustedGeneration,
    rollbackSourceRevisionId,
    [...diff.unavailableDependents].sort(),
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
    return {
      revision: published.revision,
      horizons: diff.horizons,
      warnings,
    };
  } catch (error) {
    rethrowAsStorageRefusal(error, 'config-publish-revision');
  }
}

function projectSingleApplyAnswer(
  tx: StorageReadTx,
  input: ApplyPayload,
  _source: {
    readonly written?: ConfigApplyTextResult | undefined;
    readonly receipt?: StoredIdempotencyReceipt | null | undefined;
  }
): ConfigApplyTextResult {
  const commandRequestKey = singleCommandRequestKey(input);
  const evidence = verifyConfigPublicationEvidenceInTx(tx, {
    operation: 'config.apply',
    scopeKind: input.key.scopeKind,
    ownerId: input.key.ownerId,
    requestId: input.requestId,
    commandRequestKey,
    commandInputHash: singleCommandInputHash(input),
    expectedSingleKey: input.key,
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
  return {
    revision,
    horizons: diff.horizons,
    warnings,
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

  const toPolicyMember = (
    m: Parameters<NonNullable<Parameters<typeof applyConfigBundleInTx>[0]['checkMember']>>[0]
  ): ConfigPublicationMember => ({
    key: m.key,
    action: m.action,
    expectedRevisionId: m.expectedRevisionId,
    documentDigest: m.documentDigest,
    widening: m.widening,
    removesChannelRefusal: m.removesChannelRefusal,
    rollbackSourceRevisionId: null,
    targetGeneration: trustedGeneration,
    inputHash: commandInputHash,
    dependenciesDigest: policyDigest([
      'openkit.config-bundle.dependencies.v1',
      trustedGeneration,
      bindingsDigest,
      [...m.unavailableDependents].sort(),
    ]),
  });

  try {
    return applyConfigBundleInTx({
      tx: wrapWriteTx(ctx.tx),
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
  _source: {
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
    validateInput: (payload: unknown): ApplyPayload => {
      const parsed = ApplyPayloadRawSchema.parse(payload);
      if (parsed.key.scopeKind !== expectedScope) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Entry',
          check: 'config-apply-scope-family-mismatch',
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
      authorizeReplay: (ctx: StorageReadContext, input: ApplyPayload) => {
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
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: ApplyPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        const prior = verifyConfigPublicationEvidenceInTx(tx, {
          operation: 'config.apply',
          scopeKind: input.key.scopeKind,
          ownerId: input.key.ownerId,
          requestId: input.requestId,
          commandRequestKey: singleCommandRequestKey(input),
          commandInputHash: singleCommandInputHash(input),
          expectedSingleKey: input.key,
        });
        if (prior !== 'never-happened') return prior;
        if (expiredReceipt) return 'unknown';
        return 'never-happened';
      },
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
      authorizeReplay: (ctx: StorageReadContext, input: BundleApplyPayload) => {
        const grant = authorizeConfigPublicationInTx(ctx, {
          actor: input.actor,
          actorRef: input.actorRef as ActorRef,
          caller: input.caller,
          serverMode: input.serverMode,
          operation: 'config.bundle-apply',
          scopeKind: input.scopeKind,
          ownerId: input.ownerId,
          key: null,
          requestId: input.requestId,
        });
        return { allowed: true as const, grant };
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: BundleApplyPayload,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        const prior = verifyConfigPublicationEvidenceInTx(tx, {
          operation: 'config.bundle-apply',
          scopeKind: input.scopeKind,
          ownerId: input.ownerId,
          requestId: input.requestId,
          commandRequestKey: bundleCommandRequestKey(input),
          commandInputHash: bundleCommandInputHash(input),
          expectedBundleKeys: expectedBundleKeyStrings(input.manifest),
        });
        if (prior !== 'never-happened') return prior;
        if (expiredReceipt) return 'unknown';
        return 'never-happened';
      },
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
      return {
        targetGeneration,
        currentRevisionId: head?.revisionId ?? null,
        selected,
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
        return {
          valid: errors.length === 0 && diff.nonLockoutOk,
          key: input.key,
          targetGeneration,
          documentDigest: descriptor.computeDocumentDigest(parsed.document),
          warnings: parsed.warnings,
          horizons: diff.horizons,
          unavailableDependents: diff.unavailableDependents,
          widening: diff.widening,
          nonLockoutOk: diff.nonLockoutOk,
          errors,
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
