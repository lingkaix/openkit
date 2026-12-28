import {
  CONFIG_KIND_METADATA,
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigKindId,
  ConfigKindIdSchema,
  type ConfigScopeKind,
  ConfigScopeKindSchema,
} from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import { WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import {
  applyConfigBundleInTx,
  type ConfigBundleApplyResult,
  type ExportedConfigBundle,
  exportConfigBundleInTx,
} from '../config/config-bundle.js';
import {
  type AnyConfigKindDescriptor,
  applyTextConfigChangeInTx,
} from '../config/config-kind-descriptors.js';
import { ALL_S2_CONFIG_KIND_DESCRIPTORS } from '../config/config-service.js';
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
  type RawRevisionRow,
  readConfigHeadInTx,
  readConfigRevisionInTx,
  readTurnConfigRefsInTx,
  recordTurnConfigRefsInTx,
} from '../config/config-spine-sql.js';
import { OperationError } from '../operation-error-core.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  readWorkspaceIdentityInTx,
  type WorkspaceIdentityFromStorage,
} from '../storage/workspace-identity-read.js';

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
    )?.ok === 1
  );
}

function requireConfigTablesInWriteTx(tx: StorageReadTx): void {
  if (!hasConfigTables(tx)) {
    throw new OperationError(
      'precondition',
      'Standing configuration tables are not initialized in this database yet.',
      409
    );
  }
}

function requireDescriptor(kind: ConfigKindId): AnyConfigKindDescriptor {
  const descriptor = ALL_S2_CONFIG_KIND_DESCRIPTORS.get(kind);
  if (!descriptor) {
    throw new OperationError('invalid_request', `Unsupported configuration kind: ${kind}.`, 400);
  }
  return descriptor;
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

const ApplyPayloadSchema = z
  .object({
    key: ConfigEntityKeySchema,
    expectedRevisionId: z.string().min(1).nullable(),
    text: z.string().nullable(),
    remove: z.boolean().default(false),
    proposer: ActorRefPayloadSchema,
    reason: z.string().min(1),
    requestKey: z.string().min(1),
    decisionId: z.string().min(1),
    auditEventId: z.string().min(1),
    targetGeneration: z.string().min(1),
    rollbackSourceRevisionId: z.string().min(1).nullable().optional(),
    allowChannelRefusalRemoval: z.boolean().default(true),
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

const BundleApplyPayloadSchema = z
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
    dryRun: z.boolean().default(false),
    proposer: ActorRefPayloadSchema,
    reason: z.string().min(1),
    requestId: z.string().min(1),
    decisionIdPrefix: z.string().min(1),
    auditEventIdPrefix: z.string().min(1),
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
  readonly documentDigest: string | null;
  readonly warnings: readonly ConfigExtensionWarning[];
  readonly horizons: readonly ConfigFieldHorizon[];
  readonly unavailableDependents: readonly string[];
  readonly widening: boolean;
  readonly nonLockoutOk: boolean;
  readonly errors: readonly string[];
}

export interface ConfigApplyTextResult {
  readonly revision: ConfigStoredRevision<unknown>;
  readonly horizons: readonly ConfigFieldHorizon[];
  readonly warnings: readonly ConfigExtensionWarning[];
  readonly replayed: boolean;
}

type ReadPayload = z.infer<typeof ReadPayloadSchema>;
type ListHeadsPayload = z.infer<typeof ListHeadsPayloadSchema>;
type ListRevisionsPayload = z.infer<typeof ListRevisionsPayloadSchema>;
type ExportPayload = z.infer<typeof ExportPayloadSchema>;
type ValidatePayload = z.infer<typeof ValidatePayloadSchema>;
type ApplyPayload = z.infer<typeof ApplyPayloadSchema>;
type BundleExportPayload = z.infer<typeof BundleExportPayloadSchema>;
type BundleApplyPayload = z.infer<typeof BundleApplyPayloadSchema>;
type RecordTurnRefsPayload = z.infer<typeof RecordTurnRefsPayloadSchema>;
type ReadTurnRefsPayload = z.infer<typeof ReadTurnRefsPayloadSchema>;
type ReadWorkspaceIdentityPayload = z.infer<typeof ReadWorkspaceIdentityPayloadSchema>;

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
        throw new OperationError(
          'not_found',
          `Standing configuration ${input.key.kind}/${input.key.instanceId} has no exportable revision.`,
          404
        );
      }
      const sql = wrapReadTx(ctx.tx);
      const descriptor = requireDescriptor(input.key.kind);
      const head = readConfigHeadInTx(sql, descriptor, input.key);
      const selected = input.revisionId
        ? readConfigRevisionInTx(sql, descriptor, input.key, input.revisionId)
        : head;
      if (!selected || selected.removed || !selected.document) {
        throw new OperationError(
          'not_found',
          `Standing configuration ${input.key.kind}/${input.key.instanceId} has no active exportable revision.`,
          404
        );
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

  validateText: {
    kind: 'read',
    op: 'config.spine.validate',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): ValidatePayload => ValidatePayloadSchema.parse(payload),
    bindSubject: (input: ValidatePayload) => bindScopeDbKey(input.key.scopeKind, input.key.ownerId),
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as ConfigValidateTextResult,
    handler: (ctx, input: ValidatePayload): ConfigValidateTextResult => {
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
  },

  applyText: {
    kind: 'write',
    op: 'config.spine.apply',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): ApplyPayload => ApplyPayloadSchema.parse(payload),
    bindSubject: (input: ApplyPayload) => bindScopeDbKey(input.key.scopeKind, input.key.ownerId),
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as ConfigApplyTextResult,
    answer: {
      requested: (_ctx, input: ApplyPayload) => input.key.ownerId,
      key: (output: ConfigApplyTextResult) => output.revision.key.ownerId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: ApplyPayload): ConfigApplyTextResult => {
      requireConfigTablesInWriteTx(ctx.readTx);
      const sql = wrapWriteTx(ctx.tx);
      const descriptor = requireDescriptor(input.key.kind);
      const applied = applyTextConfigChangeInTx({
        tx: sql,
        descriptor,
        key: input.key,
        expectedRevisionId: input.expectedRevisionId,
        text: input.text,
        remove: input.remove,
        proposer: input.proposer as ActorRef,
        reason: input.reason,
        requestKey: input.requestKey,
        decisionId: input.decisionId,
        auditEventId: input.auditEventId,
        publishedAt: ctx.now,
        targetGeneration: input.targetGeneration,
        rollbackSourceRevisionId: input.rollbackSourceRevisionId ?? null,
        authorizer: ({ removesChannelRefusal }) => {
          if (removesChannelRefusal && !input.allowChannelRefusalRemoval) {
            return {
              allowed: false,
              reason: 'Explicit workspace.configure authority is required to lift Channel refusal.',
            };
          }
          return { allowed: true };
        },
      });
      return {
        revision: applied.revision,
        horizons: applied.diff.horizons,
        warnings: applied.warnings,
        replayed: applied.replayed,
      };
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
        throw new OperationError(
          'invalid_request',
          'Setup Bundle export requires at least one standing configuration key.',
          400
        );
      }
      return exportConfigBundleInTx({
        tx: wrapReadTx(ctx.tx),
        scopeKind: input.scopeKind,
        ownerId: input.ownerId,
        keys: input.keys,
        descriptors: ALL_S2_CONFIG_KIND_DESCRIPTORS,
      });
    },
  },

  bundleApplyDryRun: {
    kind: 'read',
    op: 'config.spine.bundle-apply-dry-run',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): BundleApplyPayload =>
      BundleApplyPayloadSchema.parse(payload),
    bindSubject: (input: BundleApplyPayload) => bindScopeDbKey(input.scopeKind, input.ownerId),
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as ConfigBundleApplyResult,
    handler: (ctx, input: BundleApplyPayload): ConfigBundleApplyResult => {
      const sql = wrapReadTx(ctx.tx);
      const effectiveTx: ConfigSqlHandle = hasConfigTables(ctx.tx)
        ? sql
        : { get: () => undefined, all: () => [], run: sql.run };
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
        decisionIdPrefix: input.decisionIdPrefix,
        auditEventIdPrefix: input.auditEventIdPrefix,
        publishedAt: new Date().toISOString(),
        authorizer: () => ({ allowed: true }),
        descriptors: ALL_S2_CONFIG_KIND_DESCRIPTORS,
      });
    },
  },

  bundleApply: {
    kind: 'write',
    op: 'config.spine.bundle-apply',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): BundleApplyPayload =>
      BundleApplyPayloadSchema.parse(payload),
    bindSubject: (input: BundleApplyPayload) => bindScopeDbKey(input.scopeKind, input.ownerId),
    authorize: () => ({ allowed: true, grant: null }),
    validateOutput: (value: unknown) => value as ConfigBundleApplyResult,
    answer: {
      requested: (_ctx, input: BundleApplyPayload) => input.ownerId,
      key: (output: ConfigBundleApplyResult) => output.ownerId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: BundleApplyPayload): ConfigBundleApplyResult => {
      requireConfigTablesInWriteTx(ctx.readTx);
      const sql = wrapWriteTx(ctx.tx);
      return applyConfigBundleInTx({
        tx: sql,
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
        dryRun: false,
        proposer: input.proposer as ActorRef,
        reason: input.reason,
        requestId: input.requestId,
        decisionIdPrefix: input.decisionIdPrefix,
        auditEventIdPrefix: input.auditEventIdPrefix,
        publishedAt: ctx.now,
        authorizer: () => ({ allowed: true }),
        descriptors: ALL_S2_CONFIG_KIND_DESCRIPTORS,
      });
    },
  },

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
