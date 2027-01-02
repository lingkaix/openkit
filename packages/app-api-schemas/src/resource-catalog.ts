import { ConfigReadSetSchema } from '@openkit/config-schema/config-identity';
import {
  MCP_PERSON_ACTION_MAX_TOOLS,
  McpHttpEndpointSchema,
  McpPersonActionEffectSchema,
  McpPersonActionsSchema,
  WorkspaceMcpCredentialBindingSchema,
  WorkspaceMcpHttpCredentialSinkSchema,
  WorkspaceMcpSlotIdSchema,
  WorkspaceMcpToolNameSchema,
} from '@openkit/config-schema/mcp-credentials';
import { AuditEventIdSchema, RequestIdSchema, ResourceCandidateIdSchema } from '@openkit/protocol';
import { z } from 'zod';

const CATALOG_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;

/** Authenticated actor retained in Skill version and decision lineage. */
export const SkillCatalogProducerSchema = z
  .object({ id: z.string().min(1), kind: z.enum(['user', 'agent', 'system', 'integration']) })
  .strict();

/** Exact source facts of the first admission of immutable Skill bytes. */
export const SkillCatalogProvenanceSchema = z
  .object({
    baseDigest: z.string().regex(SHA256).nullable(),
    pluginMemberKey: z.string().min(1).nullable(),
    pluginVersionDigest: z.string().regex(SHA256).nullable(),
    sourceCommit: z.string().min(1).nullable(),
    sourceLocator: z.string().min(1).max(8192).optional(),
    sourceSubpath: z.string().min(1).nullable(),
    uploadedSourceId: z.string().min(1).nullable(),
  })
  .strict();

/** One submitted catalog tree file or directory. */
export const CatalogTreeFileSchema = z
  .object({
    contentBase64: z.string().optional(),
    executable: z.boolean().optional(),
    kind: z.enum(['directory', 'file']),
    path: z.string().min(1),
  })
  .strict();

/** Redacted Skill entry shown to ordinary catalog readers. */
export const SkillCatalogEntrySchema = z
  .object({
    availability: z.enum(['available', 'removed']),
    currentDigest: z.string().regex(SHA256).nullable(),
    description: z.string().min(1).nullable(),
    displayName: z.string().min(1),
    id: z.string().regex(CATALOG_ID),
  })
  .strict();

/** Skill row on the Workspace catalog summary, including pin and version history. */
export const WorkspaceCatalogSkillSummarySchema = SkillCatalogEntrySchema.extend({
  pinDigest: z.string().regex(SHA256).nullable(),
  /** Winning native pin command, when this historical fact was retained. */
  pinAuditRef: AuditEventIdSchema.optional(),
  versions: z.array(
    z
      .object({
        contentState: z.enum(['retained', 'purged']),
        createdAt: z.string().min(1),
        digest: z.string().regex(SHA256),
      })
      .strict()
  ),
}).strict();

/** Redacted Skill version metadata. */
export const SkillCatalogVersionSchema = z
  .object({
    contentState: z.enum(['retained', 'purged']),
    createdAt: z.string().min(1),
    digest: z.string().regex(SHA256),
    digestFormat: z.literal('openkit-tree-v1'),
    entryId: z.string().regex(CATALOG_ID),
    inventory: z.array(
      z
        .object({
          executable: z.boolean(),
          kind: z.enum(['directory', 'file']),
          path: z.string().min(1),
          sha256: z.string().regex(SHA256).nullable(),
          size: z.number().int().nonnegative(),
        })
        .strict()
    ),
    producer: SkillCatalogProducerSchema,
    provenance: SkillCatalogProvenanceSchema,
    publisherVersion: z.string().min(1).nullable(),
  })
  .strict();

/** Redacted Skill candidate. */
export const SkillCatalogCandidateSchema = z
  .object({
    baseDigest: z.string().regex(SHA256).nullable(),
    candidateDigest: z.string().regex(SHA256),
    createdAt: z.string().min(1),
    decision: z
      .object({
        actor: SkillCatalogProducerSchema,
        auditRef: z.string().min(1),
        decidedAt: z.string().min(1),
      })
      .strict()
      .nullable(),
    disposition: z.enum(['proposed', 'withdrawn', 'rejected', 'promoted']),
    entryId: z.string().regex(CATALOG_ID),
    id: ResourceCandidateIdSchema,
    producer: SkillCatalogProducerSchema,
    submitter: SkillCatalogProducerSchema.nullable(),
    summary: z.string().min(1).max(4_096),
  })
  .strict();

/** Redacted MCP entry. */
export const McpCatalogEntrySchema = z
  .object({
    availability: z.enum(['available', 'removed']),
    bindingRevision: z.number().int().nonnegative(),
    currentVersionDigest: z.string().regex(SHA256).nullable(),
    displayName: z.string().min(1),
    enabled: z.boolean(),
    id: z.string().regex(CATALOG_ID),
    allowedTools: z.array(WorkspaceMcpToolNameSchema),
    schemaPolicy: z.enum(['pinned', 'tracking']).nullable(),
    timeoutMs: z.number().int().positive().nullable(),
    transportKind: z.literal('http').nullable(),
    versions: z.array(
      z
        .object({
          createdAt: z.string().min(1),
          digest: z.string().regex(SHA256),
          transportKind: z.literal('http').nullable(),
        })
        .strict()
    ),
  })
  .strict();

/**
 * The Agents that use a server by default in one Workspace. Absent when the server supplies nothing
 * there. The profile that one person chose can differ from the default.
 */
export const McpCatalogUsageShape = {
  usedByAgents: z
    .array(z.object({ agentId: z.string().min(1), name: z.string().min(1) }).strict())
    .optional(),
};

/** Redacted plugin entry. */
export const PluginCatalogEntrySchema = z
  .object({
    availability: z.enum(['available', 'removed']),
    description: z.string().nullable(),
    displayName: z.string().min(1),
    id: z.string().regex(CATALOG_ID),
    installedVersionDigest: z.string().regex(SHA256).nullable(),
    memberCount: z.number().int().nonnegative(),
  })
  .strict();

/** Workspace catalog overview. */
export const WorkspaceCatalogSummarySchema = z
  .object({
    readSet: ConfigReadSetSchema,
    candidates: z.array(SkillCatalogCandidateSchema),
    mcp: z.array(McpCatalogEntrySchema.safeExtend(McpCatalogUsageShape)),
    plugins: z.array(PluginCatalogEntrySchema),
    revision: z.number().int().nonnegative(),
    skills: z.array(WorkspaceCatalogSkillSummarySchema),
  })
  .strict();

/** List Skills response. */
export const ListSkillCatalogResponseSchema = z.object({ items: z.array(SkillCatalogEntrySchema) });
/** Exact version history with immutable provenance. */
export const ListSkillVersionsResponseSchema = z
  .object({ items: z.array(SkillCatalogVersionSchema) })
  .strict();
/** One retained version, including historical removed versions. */
export const ReadSkillVersionResponseSchema = z
  .object({ version: SkillCatalogVersionSchema })
  .strict();
/** One exact digest-verified file; byte encoding does not infer text. */
export const ReadSkillContentResponseSchema = z
  .object({
    contentBase64: z.string(),
    digest: z.string().regex(SHA256),
    entryId: z.string().regex(CATALOG_ID),
    path: z.string().min(1),
  })
  .strict();
/** Exact inventory differences for two verified retained versions. */
export const DiffSkillVersionsResponseSchema = z
  .object({
    baseDigest: z.string().regex(SHA256),
    candidateDigest: z.string().regex(SHA256),
    changes: z.array(
      z
        .object({
          after: SkillCatalogVersionSchema.shape.inventory.element.nullable(),
          before: SkillCatalogVersionSchema.shape.inventory.element.nullable(),
          path: z.string().min(1),
        })
        .strict()
    ),
    entryId: z.string().regex(CATALOG_ID),
  })
  .strict();
/** List MCP response. */
export const ListMcpCatalogResponseSchema = z.object({ items: z.array(McpCatalogEntrySchema) });
/** List plugin response. */
export const ListPluginCatalogResponseSchema = z.object({
  items: z.array(PluginCatalogEntrySchema),
});
/** Catalog summary response. */
export const GetWorkspaceCatalogResponseSchema = WorkspaceCatalogSummarySchema;

/** Create or import a Skill. */
export const ImportSkillRequestSchema = z
  .object({
    activate: z.boolean().default(true),
    displayName: z
      .string()
      .min(1)
      .refine(
        (value) => [...value].length <= 256,
        'Skill display names must be at most 256 Unicode characters.'
      )
      .meta({ maxLength: 256 }),
    expectedReadSet: ConfigReadSetSchema,
    id: z.string().max(255).regex(CATALOG_ID).optional(),
    requestId: RequestIdSchema,
    tree: z.array(CatalogTreeFileSchema).min(1).optional(),
    source: z.string().min(1).max(8192).optional(),
    sourceSubpath: z.string().min(1).max(4096).optional(),
    sourceSkillName: z.string().min(1).max(256).optional(),
  })
  .strict()
  .refine((input) => (input.tree === undefined) !== (input.source === undefined), {
    message: 'Supply exactly one uploaded tree or ecosystem source.',
  })
  .refine(
    (input) =>
      input.source !== undefined ||
      (input.sourceSubpath === undefined && input.sourceSkillName === undefined),
    {
      message: 'Source selectors require an ecosystem source.',
    }
  );

/** Skill import response. */
export const ImportSkillResponseSchema = z
  .object({
    entry: SkillCatalogEntrySchema,
    revision: z.number().int().nonnegative(),
    version: SkillCatalogVersionSchema,
  })
  .strict();

/** Submit a Skill candidate. */
export const SubmitSkillCandidateRequestSchema = z
  .object({
    baseDigest: z.string().regex(SHA256).nullable(),
    expectedReadSet: ConfigReadSetSchema,
    requestId: RequestIdSchema,
    summary: z.string().min(1).max(4_096),
    tree: z.array(CatalogTreeFileSchema).min(1),
  })
  .strict();

/** Candidate mutation response. */
export const SkillCandidateResponseSchema = z
  .object({
    candidate: SkillCatalogCandidateSchema,
    revision: z.number().int().nonnegative(),
  })
  .strict();

/** Promote, reject, or withdraw a candidate. */
export const DecideSkillCandidateRequestSchema = z
  .object({
    decision: z.enum(['promoted', 'rejected', 'withdrawn']),
    expectedCurrentDigest: z.string().regex(SHA256).nullable(),
    expectedReadSet: ConfigReadSetSchema,
    requestId: RequestIdSchema,
  })
  .strict();

/** Select current Skill digest or pin. */
export const SelectSkillVersionRequestSchema = z
  .object({
    digest: z.string().regex(SHA256).nullable(),
    expectedCurrentDigest: z.string().regex(SHA256).nullable(),
    expectedReadSet: ConfigReadSetSchema,
    requestId: RequestIdSchema,
  })
  .strict();

/** Compare-and-set mutation of an exact Workspace Skill pin. */
export const SetSkillPinRequestSchema = z
  .object({
    digest: z.string().regex(SHA256).nullable(),
    expectedPinDigest: z.string().regex(SHA256).nullable(),
    expectedReadSet: ConfigReadSetSchema,
    requestId: RequestIdSchema,
  })
  .strict();

/** Revision-protected Skill removal or explicit payload purge. */
export const RemoveSkillRequestSchema = z
  .object({
    expectedReadSet: ConfigReadSetSchema,
    requestId: RequestIdSchema,
  })
  .strict();

/** Catalog revision response. */
export const CatalogMutationResponseSchema = z
  .object({
    revision: z.number().int().nonnegative(),
  })
  .strict();

/** Non-secret summary of tools currently open to people on an updated MCP binding. */
export const McpPersonActionsSummarySchema = z
  .object({
    preserved: z.boolean(),
    tools: z
      .array(
        z
          .object({
            name: WorkspaceMcpToolNameSchema,
            effect: McpPersonActionEffectSchema,
          })
          .strict()
      )
      .min(1)
      .max(MCP_PERSON_ACTION_MAX_TOOLS),
    credentialSlots: z.array(WorkspaceMcpSlotIdSchema).max(16),
  })
  .strict();

/** MCP binding mutation response, reporting kept or updated person Actions explicitly. */
export const McpBindingMutationResponseSchema = CatalogMutationResponseSchema.safeExtend({
  personActions: McpPersonActionsSummarySchema.optional(),
}).strict();

/** Create an inactive MCP configuration. */
export const CreateMcpConfigRequestSchema = z
  .object({
    allowedTools: z.array(WorkspaceMcpToolNameSchema),
    declaration: z
      .object({
        kind: z.literal('http'),
        endpoint: McpHttpEndpointSchema,
        headers: z.record(z.string(), z.string()).optional(),
      })
      .strict(),
    displayName: z.string().min(1),
    expectedReadSet: ConfigReadSetSchema,
    id: z.string().regex(CATALOG_ID).optional(),
    requestId: RequestIdSchema,
  })
  .strict();

/** MCP create response. */
export const CreateMcpConfigResponseSchema = z
  .object({
    entry: McpCatalogEntrySchema,
    revision: z.number().int().nonnegative(),
    versionDigest: z.string().regex(SHA256),
  })
  .strict();

/** Select an MCP configuration version. */
export const SelectMcpVersionRequestSchema = z
  .object({
    digest: z.string().regex(SHA256),
    expectedCurrentDigest: z.string().regex(SHA256).nullable(),
    expectedReadSet: ConfigReadSetSchema,
    requestId: RequestIdSchema,
  })
  .strict();

/** Update an MCP binding; omitted credentials or personActions preserve current values, and null personActions removes them. */
export const UpdateMcpBindingRequestSchema = z
  .object({
    allowedTools: z.array(WorkspaceMcpToolNameSchema).min(1),
    bindingRevision: z.number().int().nonnegative(),
    credentialBindings: z
      .array(
        WorkspaceMcpCredentialBindingSchema.safeExtend({
          sink: WorkspaceMcpHttpCredentialSinkSchema,
        })
      )
      .optional(),
    enabled: z.boolean(),
    expectedReadSet: ConfigReadSetSchema,
    personActions: McpPersonActionsSchema.nullable().optional(),
    requestId: RequestIdSchema,
    schemaPolicy: z.enum(['pinned', 'tracking']),
    timeoutMs: z.number().int().positive().max(2_147_483_647).default(60_000),
  })
  .strict();

/** Import a plugin from an uploaded tree of files. */
export const ImportPluginRequestSchema = z
  .object({
    /** Explicit scoped ids for original package names that require remapping. */
    pluginId: z.string().regex(CATALOG_ID).optional(),
    memberIds: z.record(z.string().min(1), z.string().regex(CATALOG_ID)).optional(),
    expectedReadSet: ConfigReadSetSchema,
    install: z.boolean().default(true),
    requestId: RequestIdSchema,
    selectedPackageKeys: z.array(z.string().min(1)).optional(),
    tree: z.array(CatalogTreeFileSchema).min(1),
  })
  .strict();

/** Plugin import response. */
export const ImportPluginResponseSchema = z
  .object({
    /** Omitted unsupported components; an empty list denotes complete admission. */
    diagnostics: z.array(
      z.object({ packageKey: z.string().min(1), reason: z.string().min(1) }).strict()
    ),
    entry: PluginCatalogEntrySchema,
    revision: z.number().int().nonnegative(),
    versionDigest: z.string().regex(SHA256),
  })
  .strict();

/** Get workspace catalog response. */
export type GetWorkspaceCatalogResponse = z.infer<typeof GetWorkspaceCatalogResponseSchema>;
/** Import skill request. */
export type ImportSkillRequest = z.infer<typeof ImportSkillRequestSchema>;
/** Import skill response. */
export type ImportSkillResponse = z.infer<typeof ImportSkillResponseSchema>;
/** Submit skill candidate request. */
export type SubmitSkillCandidateRequest = z.infer<typeof SubmitSkillCandidateRequestSchema>;
/** Skill candidate mutation response. */
export type SkillCandidateResponse = z.infer<typeof SkillCandidateResponseSchema>;
/** Decide skill candidate request. */
export type DecideSkillCandidateRequest = z.infer<typeof DecideSkillCandidateRequestSchema>;
/** Select skill version request. */
export type SelectSkillVersionRequest = z.infer<typeof SelectSkillVersionRequestSchema>;
/** Catalog revision response. */
export type CatalogMutationResponse = z.infer<typeof CatalogMutationResponseSchema>;
/** MCP binding mutation response. */
export type McpBindingMutationResponse = z.infer<typeof McpBindingMutationResponseSchema>;
/** Create MCP config request. */
export type CreateMcpConfigRequest = z.infer<typeof CreateMcpConfigRequestSchema>;
/** Create MCP config response. */
export type CreateMcpConfigResponse = z.infer<typeof CreateMcpConfigResponseSchema>;
/** Select MCP version request. */
export type SelectMcpVersionRequest = z.infer<typeof SelectMcpVersionRequestSchema>;
/** Update MCP binding request. */
export type UpdateMcpBindingRequest = z.infer<typeof UpdateMcpBindingRequestSchema>;
/** Import plugin request. */
export type ImportPluginRequest = z.infer<typeof ImportPluginRequestSchema>;
/** Import plugin response. */
export type ImportPluginResponse = z.infer<typeof ImportPluginResponseSchema>;
/** List skill catalog response. */
export type ListSkillCatalogResponse = z.infer<typeof ListSkillCatalogResponseSchema>;
/** List MCP catalog response. */
export type ListMcpCatalogResponse = z.infer<typeof ListMcpCatalogResponseSchema>;
/** List plugin catalog response. */
export type ListPluginCatalogResponse = z.infer<typeof ListPluginCatalogResponseSchema>;
