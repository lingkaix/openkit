import {
  ConfigBundleManifestV1Schema,
  ConfigBundleTargetBindingsSchema,
} from '@openkit/config-schema/config-bundle';
import {
  ConfigActivationHorizonSchema,
  ConfigEntityKeySchema,
  ConfigKindIdSchema,
  ConfigScopeKindSchema,
  ResourceDigestSchema,
} from '@openkit/config-schema/config-identity';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';
import { ConfigReadSetSchema } from './runtime-config.js';

/** Located warning emitted when authored descriptive input carries an unknown additive member. */
export const ConfigExtensionWarningSchema = z
  .object({
    path: z.string().min(1),
    key: z.string().min(1),
    message: z.string().min(1),
  })
  .strict();

/** One field-level activation horizon report produced by diff or apply. */
export const ConfigFieldHorizonSchema = z
  .object({
    fieldPath: z.string().min(1),
    horizon: ConfigActivationHorizonSchema,
  })
  .strict();

/** Revision metadata summary returned by config read and history operations. */
export const ConfigRevisionSummarySchema = z
  .object({
    key: ConfigEntityKeySchema,
    revisionId: ResourceDigestSchema,
    predecessorId: ResourceDigestSchema.nullable(),
    documentDigest: ResourceDigestSchema,
    documentVersion: z.number().int().positive(),
    schemaVersion: z.number().int().positive(),
    origin: z.enum(['shipped-defaults', 'admitted-import', 'publication']),
    removed: z.boolean(),
    publishedAt: z.string().min(1),
    decisionId: z.string().min(1).nullable(),
    auditEventId: z.string().min(1),
    reason: z.string().min(1).nullable(),
  })
  .strict();

export const ConfigReadRequestSchema = z
  .object({
    key: ConfigEntityKeySchema,
    revisionId: ResourceDigestSchema.optional(),
  })
  .strict();

const VAULT_SECRET_REF_PATTERN = /^vault:\/\/[A-Za-z0-9_-]{1,128}$/;

/**
 * Non-secret reviewed binding for a Server `provider-api-key` Vault reference returned by
 * authorized `config.read` of a current `vault-key` Provider head and required on `config.apply`
 * removal of that Provider (Decision 9022 / S2 §§4.7–4.8). Carries no secret value or digest.
 */
export const ConfigProviderKeyBindingSchema = z.discriminatedUnion('state', [
  z
    .object({
      secretRef: z.string().regex(VAULT_SECRET_REF_PATTERN),
      state: z.literal('active'),
      materialVersion: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      secretRef: z.string().regex(VAULT_SECRET_REF_PATTERN),
      state: z.literal('revoked'),
    })
    .strict(),
  z
    .object({
      secretRef: z.string().regex(VAULT_SECRET_REF_PATTERN),
      state: z.literal('absent'),
    })
    .strict(),
]);

export type ConfigProviderKeyBinding = z.infer<typeof ConfigProviderKeyBindingSchema>;

export const ConfigReadResponseSchema = z
  .object({
    key: ConfigEntityKeySchema,
    targetGeneration: ResourceDigestSchema,
    currentRevisionId: ResourceDigestSchema.nullable(),
    selectedRevision: ConfigRevisionSummarySchema.nullable(),
    document: z.record(z.string(), z.unknown()).nullable(),
    providerKeyBinding: ConfigProviderKeyBindingSchema.optional(),
    readSet: ConfigReadSetSchema.optional(),
  })
  .strict();

export const ConfigListRequestSchema = z
  .object({
    scopeKind: ConfigScopeKindSchema,
    ownerId: z.string().min(1),
    kind: ConfigKindIdSchema.optional(),
    includeRemoved: z.boolean().default(false),
  })
  .strict();

export const ConfigListResponseSchema = z
  .object({
    targetGeneration: ResourceDigestSchema,
    items: z.array(ConfigRevisionSummarySchema),
  })
  .strict();

export const ConfigListRevisionsRequestSchema = z
  .object({
    key: ConfigEntityKeySchema,
    afterPublishedAt: z.string().min(1).optional(),
    afterRevisionId: ResourceDigestSchema.optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

export const ConfigListRevisionsResponseSchema = z
  .object({
    key: ConfigEntityKeySchema,
    currentRevisionId: ResourceDigestSchema.nullable(),
    revisions: z.array(ConfigRevisionSummarySchema),
    more: z.boolean(),
  })
  .strict();

export const ConfigExportRequestSchema = z
  .object({
    key: ConfigEntityKeySchema,
    revisionId: ResourceDigestSchema.optional(),
  })
  .strict();

export const ConfigExportResponseSchema = z
  .object({
    key: ConfigEntityKeySchema,
    currentRevisionId: ResourceDigestSchema.nullable(),
    revisionId: ResourceDigestSchema,
    documentDigest: ResourceDigestSchema,
    documentVersion: z.number().int().positive(),
    text: z.string(),
  })
  .strict();

export const ConfigValidateRequestSchema = z
  .object({
    key: ConfigEntityKeySchema,
    expectedRevisionId: ResourceDigestSchema.nullable(),
    text: z.string().nullable(),
    remove: z.boolean().default(false),
  })
  .strict();

export const ConfigValidateResponseSchema = z
  .object({
    valid: z.boolean(),
    key: ConfigEntityKeySchema,
    targetGeneration: ResourceDigestSchema,
    documentDigest: ResourceDigestSchema.nullable(),
    warnings: z.array(ConfigExtensionWarningSchema),
    horizons: z.array(ConfigFieldHorizonSchema),
    unavailableDependents: z.array(z.string().min(1)),
    widening: z.boolean(),
    nonLockoutOk: z.boolean(),
    errors: z.array(z.string().min(1)),
    currentReadSet: ConfigReadSetSchema.optional(),
    readSet: ConfigReadSetSchema.optional(),
  })
  .strict();

export const ConfigApplyRequestSchema = z
  .object({
    requestId: z.string().min(1),
    key: ConfigEntityKeySchema,
    targetGeneration: z.string().min(1),
    expectedRevisionId: ResourceDigestSchema.nullable(),
    expectedReadSet: ConfigReadSetSchema.optional(),
    text: z.string().nullable(),
    remove: z.boolean().default(false),
    reason: z.string().trim().min(1),
    rollbackSourceRevisionId: ResourceDigestSchema.optional(),
    approvedCandidateId: z.string().min(1).optional(),
    expectedProviderKey: ConfigProviderKeyBindingSchema.optional(),
    initialProviderApiKey: z.string().min(1).max(65_536).optional(),
  })
  .strict();

export const ConfigApplyResponseSchema = z
  .object({
    outcome: z.literal('active'),
    key: ConfigEntityKeySchema,
    revisionId: ResourceDigestSchema,
    predecessorId: ResourceDigestSchema.nullable(),
    documentDigest: ResourceDigestSchema,
    removed: z.boolean(),
    decisionId: z.string().min(1),
    auditEventId: z.string().min(1),
    publishedAt: z.string().min(1),
    horizons: z.array(ConfigFieldHorizonSchema),
    warnings: z.array(ConfigExtensionWarningSchema),
    replayed: z.boolean(),
    readSet: ConfigReadSetSchema.optional(),
    externalErasure: z
      .object({
        status: z.enum(['confirmed', 'failed', 'unknown']),
        referenceId: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

export const ConfigBundleExportRequestSchema = z
  .object({
    scopeKind: ConfigScopeKindSchema,
    ownerId: z.string().min(1),
    keys: z
      .array(z.object({ kind: ConfigKindIdSchema, instanceId: z.string().min(1) }).strict())
      .optional(),
    includeSupplyContent: z.boolean().default(false),
  })
  .strict();

export const ConfigBundleExportResponseSchema = z
  .object({
    manifest: ConfigBundleManifestV1Schema,
    files: z.record(z.string().min(1), z.string()),
    unboundCredentials: z.array(z.string().min(1)),
  })
  .strict();

export const ConfigBundleApplyRequestSchema = z
  .object({
    requestId: z.string().min(1),
    scopeKind: ConfigScopeKindSchema,
    ownerId: z.string().min(1),
    targetGeneration: z.string().min(1),
    expectedRevisions: z.record(z.string().min(1), ResourceDigestSchema.nullable()),
    manifest: ConfigBundleManifestV1Schema,
    files: z.record(z.string().min(1), z.string()),
    bindings: ConfigBundleTargetBindingsSchema.default({
      credentials: {},
      principals: {},
      resources: {},
    }),
    dryRun: z.boolean().default(false),
    reason: z.string().trim().min(1),
  })
  .strict();

export const ConfigBundleApplyResponseSchema = z
  .object({
    dryRun: z.boolean(),
    scopeKind: ConfigScopeKindSchema,
    ownerId: z.string().min(1),
    missingBindings: z.array(z.string().min(1)),
    results: z.array(
      z
        .object({
          key: ConfigEntityKeySchema,
          revisionId: ResourceDigestSchema.nullable(),
          documentDigest: ResourceDigestSchema,
          horizons: z.array(ConfigFieldHorizonSchema),
          warnings: z.array(ConfigExtensionWarningSchema),
        })
        .strict()
    ),
  })
  .strict();

export const ListenerTlsRenewResponseSchema = z
  .object({
    status: z.enum(['unchanged', 'renewed', 'restart_required']),
    certificateNotAfter: z.string().nullable(),
    auditEventId: z.string().min(1),
  })
  .strict();

/**
 * Uniform S2 configuration operations replacing `runtime.file-*` and `runtime.reload`.
 * Every operation routes through the Policy Kernel on exact `(scopeKind, ownerId, kind, instanceId)`.
 */
export const CONFIG_OPERATION_DEFINITIONS = {
  'config.read': {
    stability: 'release-coupled',
    description:
      'Read one standing configuration entity at its current head or an immutable revision.',
    inputSchema: ConfigReadRequestSchema,
    outputSchema: ConfigReadResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'config-scope' },
    target: { kind: 'configured-runtime-target' },
    policyOperation: 'api.call',
    mutating: false,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'config.list': {
    stability: 'release-coupled',
    description: 'List authorized standing configuration heads within a scope.',
    inputSchema: ConfigListRequestSchema,
    outputSchema: ConfigListResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'config-scope' },
    target: { kind: 'configured-runtime-target' },
    policyOperation: 'api.call',
    mutating: false,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'config.list-revisions': {
    stability: 'release-coupled',
    description: 'Enumerate immutable revision history for one standing configuration entity.',
    inputSchema: ConfigListRevisionsRequestSchema,
    outputSchema: ConfigListRevisionsResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'config-scope' },
    target: { kind: 'configured-runtime-target' },
    policyOperation: 'api.call',
    mutating: false,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'config.export': {
    stability: 'release-coupled',
    description: 'Export editable text for one exact standing configuration revision.',
    inputSchema: ConfigExportRequestSchema,
    outputSchema: ConfigExportResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating: false,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'config.validate': {
    stability: 'release-coupled',
    description: 'Validate and diff candidate configuration text without writing or activating.',
    inputSchema: ConfigValidateRequestSchema,
    outputSchema: ConfigValidateResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'config-scope' },
    target: { kind: 'configured-runtime-target' },
    policyOperation: 'api.call',
    mutating: false,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'config.apply': {
    stability: 'release-coupled',
    description: 'Commit and activate one standing configuration revision or removal atomically.',
    inputSchema: ConfigApplyRequestSchema,
    outputSchema: ConfigApplyResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'config-scope' },
    target: { kind: 'configured-runtime-target' },
    policyOperation: 'api.call',
    mutating: true,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSensitivity: 'secret stdin',
  },
  'config.bundle-export': {
    stability: 'release-coupled',
    description: 'Export one scope as a portable secret-free Setup Bundle v1.',
    inputSchema: ConfigBundleExportRequestSchema,
    outputSchema: ConfigBundleExportResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating: false,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'config.bundle-apply': {
    stability: 'release-coupled',
    description: 'Dry-run or atomically apply a Setup Bundle v1 within one target database.',
    inputSchema: ConfigBundleApplyRequestSchema,
    outputSchema: ConfigBundleApplyResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating: true,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
  'runtime.tls-renew': {
    stability: 'release-coupled',
    description:
      'Re-read and swap renewed X.509 certificate pair at existing configured TLS paths.',
    inputSchema: z.object({}).strict(),
    outputSchema: ListenerTlsRenewResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating: true,
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
  },
} as const satisfies Record<string, OperationDefinition>;
