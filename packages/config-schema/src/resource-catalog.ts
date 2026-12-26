import { AuditEventIdSchema, ResourceCandidateIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import {
  ConnectorCatalogSchema,
  ConnectorEntrySchema,
  ConnectorVersionSchema,
} from './action-declaration.js';
import {
  digestMcpConfig,
  McpPersonActionsReaderSchema,
  McpPersonActionsSchema,
  McpPersonActionsViewSchema,
  mcpCatalogContainsRawSecret,
  WorkspaceMcpCredentialBindingSchema,
  WorkspaceMcpToolNameSchema,
} from './mcp-catalog.js';
import { McpHttpEndpointSchema } from './mcp-credentials.js';
import { OPENKIT_TREE_DIGEST_FORMAT } from './tree-digest.js';

const CATALOG_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HTTP_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const RESERVED_PLUGIN_ENV = new Set(['PLUGIN_ROOT', 'PLUGIN_DATA']);

/** Stable scoped catalog identifier. */
export const ResourceCatalogIdSchema = z.string().regex(CATALOG_ID);

/** Canonical lowercase SHA-256 digest. */
export const ResourceDigestSchema = z.string().regex(SHA256_DIGEST);

/** Closed Supply catalog target kinds tracked by per-target publication audit proofs. */
export const CatalogTargetKindSchema = z.enum([
  'skill',
  'skill-candidate',
  'mcp',
  'shared-mcp-disable',
  'plugin',
  'connector',
]);
export type CatalogTargetKind = z.infer<typeof CatalogTargetKindSchema>;

/** Stable per-target publication audit key (`<targetKind>:<targetId>`). */
export const CatalogTargetKeySchema = z.string().superRefine((value, context) => {
  const separator = value.indexOf(':');
  if (separator <= 0 || separator === value.length - 1) {
    context.addIssue({
      code: 'custom',
      message: 'Catalog target key must use <targetKind>:<targetId> format.',
    });
    return;
  }
  const kind = value.slice(0, separator);
  const id = value.slice(separator + 1);
  if (kind === 'skill-candidate') {
    if (!ResourceCandidateIdSchema.safeParse(id).success) {
      context.addIssue({
        code: 'custom',
        message: 'Skill candidate target key requires a valid candidate ID.',
      });
    }
    return;
  }
  if (
    kind === 'skill' ||
    kind === 'mcp' ||
    kind === 'shared-mcp-disable' ||
    kind === 'plugin' ||
    kind === 'connector'
  ) {
    if (!ResourceCatalogIdSchema.safeParse(id).success) {
      context.addIssue({
        code: 'custom',
        message: `Catalog target key for ${kind} requires a valid catalog ID.`,
      });
    }
    return;
  }
  context.addIssue({
    code: 'custom',
    message: `Unsupported catalog target kind: ${kind}.`,
  });
});
export type CatalogTargetKey = z.infer<typeof CatalogTargetKeySchema>;

/** Actor recorded on catalog provenance. */
export const CatalogProducerSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(['user', 'agent', 'system', 'integration']),
  })
  .strict();

/** File or directory inventory row retained with a Skill or package version. */
export const ResourceInventoryEntrySchema = z
  .object({
    executable: z.boolean(),
    kind: z.enum(['directory', 'file']),
    path: z.string().min(1),
    sha256: ResourceDigestSchema.nullable(),
    size: z.number().int().nonnegative(),
  })
  .strict();

/** Immutable Skill identity and provenance with explicit payload retention disposition. */
export const SkillVersionRecordSchema = z
  .object({
    contentState: z.enum(['retained', 'purged']).default('retained'),
    createdAt: z.string().min(1),
    digest: ResourceDigestSchema,
    digestFormat: z.literal(OPENKIT_TREE_DIGEST_FORMAT),
    entryId: ResourceCatalogIdSchema,
    inventory: z.array(ResourceInventoryEntrySchema),
    producer: CatalogProducerSchema,
    provenance: z
      .object({
        baseDigest: ResourceDigestSchema.nullable().default(null),
        pluginMemberKey: z.string().min(1).nullable().default(null),
        pluginVersionDigest: ResourceDigestSchema.nullable().default(null),
        sourceCommit: z.string().min(1).nullable().default(null),
        sourceLocator: z.string().min(1).max(8192).optional(),
        sourceSubpath: z.string().min(1).nullable().default(null),
        uploadedSourceId: z.string().min(1).nullable().default(null),
      })
      .strict(),
    publisherVersion: z.string().min(1).nullable().default(null),
  })
  .strict();

/** Workspace or server Skill catalog entry. */
export const SkillEntryRecordSchema = z
  .object({
    availability: z.enum(['available', 'removed']),
    currentDigest: ResourceDigestSchema.nullable(),
    description: z.string().min(1).nullable().default(null),
    displayName: z.string().min(1),
    id: ResourceCatalogIdSchema,
  })
  .strict();

/** Exact pin of one Skill version for the owning Workspace. */
export const SkillPinRecordSchema = z
  .object({
    digest: ResourceDigestSchema,
    entryId: ResourceCatalogIdSchema,
    /** Existing admission Audit of the command that published this exact pin. */
    pinAuditRef: AuditEventIdSchema.optional(),
  })
  .strict();

/** Immutable declarative Light App template revision; native admission validates its exact definition. */
export const LightAppDefinitionVersionRecordSchema = z
  .object({
    createdAt: z.string().min(1),
    definitionJson: z
      .string()
      .min(1)
      .max(262_144)
      .refine(
        (value) => Buffer.byteLength(value, 'utf8') <= 262_144,
        'Light App definition exceeds the 256 KiB UTF-8 limit.'
      ),
    digest: ResourceDigestSchema,
    entryId: ResourceCatalogIdSchema,
    parentDigest: ResourceDigestSchema.nullable(),
    producer: CatalogProducerSchema,
  })
  .strict();

/** Workspace-owned reusable Light App definition identity and future-use default. */
export const LightAppDefinitionEntryRecordSchema = z
  .object({
    availability: z.enum(['available', 'removed']),
    currentDigest: ResourceDigestSchema.nullable(),
    displayName: z.string().min(1),
    id: ResourceCatalogIdSchema,
  })
  .strict();

/** Exact Light App template pin for explicit future creation or activation. */
export const LightAppDefinitionPinRecordSchema = z
  .object({ digest: ResourceDigestSchema, entryId: ResourceCatalogIdSchema })
  .strict();

const LightAppDefinitionCatalogSchema = z
  .object({
    entries: z.array(LightAppDefinitionEntryRecordSchema).default([]),
    pins: z.array(LightAppDefinitionPinRecordSchema).default([]),
    versions: z.array(LightAppDefinitionVersionRecordSchema).default([]),
  })
  .strict();

/** Bounded Skill candidate requesting promotion review. */
export const SkillCandidateRecordSchema = z
  .object({
    baseDigest: ResourceDigestSchema.nullable(),
    candidateDigest: ResourceDigestSchema,
    createdAt: z.string().min(1),
    decision: z
      .object({
        actor: CatalogProducerSchema,
        auditRef: z.string().min(1),
        decidedAt: z.string().min(1),
      })
      .strict()
      .nullable()
      .default(null),
    disposition: z.enum(['proposed', 'withdrawn', 'rejected', 'promoted']),
    entryId: ResourceCatalogIdSchema,
    evidenceRefs: z.array(z.string().min(1)).default([]),
    id: ResourceCandidateIdSchema,
    producer: CatalogProducerSchema,
    submitter: CatalogProducerSchema.nullable().default(null),
    summary: z.string().min(1).max(4_096),
  })
  .strict();

/** Retained stdio configuration for version history and digest verification. */
export const McpStdioDeclarationSchema = z
  .object({
    args: z.array(z.string()).default([]),
    command: z.string().min(1),
    cwd: z.string().min(1).nullable().default(null),
    environment: z.record(z.string().regex(ENVIRONMENT_NAME), z.string()).default({}),
    environmentSlots: z
      .record(
        z.string().regex(ENVIRONMENT_NAME),
        z.object({ credentialSlot: z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/) }).strict()
      )
      .default({}),
    kind: z.literal('stdio'),
  })
  .strict()
  .superRefine((value, context) => {
    for (const name of [
      ...Object.keys(value.environment),
      ...Object.keys(value.environmentSlots),
    ]) {
      if (RESERVED_PLUGIN_ENV.has(name)) {
        context.addIssue({
          code: 'custom',
          message: `Reserved MCP environment name cannot be configured: ${name}.`,
          path: ['environment', name],
        });
      }
    }
    if (mcpCatalogContainsRawSecret(value)) {
      context.addIssue({
        code: 'custom',
        message: 'Workspace MCP catalogs must not contain raw-secret-shaped strings.',
      });
    }
  });

/** Non-secret Streamable HTTP declaration stored on an MCP configuration version. */
export const McpHttpDeclarationSchema = z
  .object({
    endpoint: McpHttpEndpointSchema,
    headers: z.record(z.string().regex(HTTP_HEADER_NAME), z.string()).default({}),
    kind: z.literal('http'),
  })
  .strict()
  .superRefine((value, context) => {
    if (mcpCatalogContainsRawSecret(value)) {
      context.addIssue({
        code: 'custom',
        message: 'Workspace MCP catalogs must not contain raw-secret-shaped strings.',
      });
    }
  });

/** Stored MCP declaration. New Gateway versions use McpHttpDeclarationSchema. */
export const McpValidatedDeclarationSchema = z.discriminatedUnion('kind', [
  McpStdioDeclarationSchema,
  McpHttpDeclarationSchema,
]);

/** Immutable MCP configuration version. */
export const McpConfigVersionRecordSchema = z
  .object({
    createdAt: z.string().min(1),
    declaration: McpValidatedDeclarationSchema,
    digest: ResourceDigestSchema,
    digestFormat: z.literal('openkit-mcp-config-v1'),
    entryId: ResourceCatalogIdSchema,
    packageRootDigest: ResourceDigestSchema.nullable().default(null),
    pluginVersionDigest: ResourceDigestSchema.nullable().default(null),
    provenance: z
      .object({
        pluginMemberKey: z.string().min(1).nullable().default(null),
        sourceCommit: z.string().min(1).nullable().default(null),
        uploadedSourceId: z.string().min(1).nullable().default(null),
      })
      .strict(),
    publisherLabel: z.string().min(1).nullable().default(null),
  })
  .strict();

/** Workspace MCP catalog entry. */
export const McpEntryRecordSchema = z
  .object({
    availability: z.enum(['available', 'removed']),
    currentVersionDigest: ResourceDigestSchema.nullable(),
    displayName: z.string().min(1),
    id: ResourceCatalogIdSchema,
  })
  .strict();

/** Mutable Workspace MCP binding. */
export const McpBindingRecordSchema = z
  .object({
    allowedTools: z.array(WorkspaceMcpToolNameSchema).min(1),
    credentialBindings: z.array(WorkspaceMcpCredentialBindingSchema).default([]),
    enabled: z.boolean(),
    entryId: ResourceCatalogIdSchema,
    packageDataKey: z.string().min(1),
    /** Additive administrator opening of exact tools and separate grants to people; never enforces subset-of-allowedTools in the stored reader. */
    personActions: McpPersonActionsSchema.optional(),
    pinnedSchemaSnapshotId: z.string().min(1).nullable().default(null),
    revision: z.number().int().nonnegative(),
    schemaPolicy: z.enum(['pinned', 'tracking']),
    timeoutMs: z.number().int().positive().max(2_147_483_647).default(60_000),
  })
  .strict();

/** Immutable plugin package membership row. */
export const PluginMemberRecordSchema = z
  .object({
    catalogId: ResourceCatalogIdSchema,
    kind: z.enum(['skill', 'mcp']),
    packageKey: z.string().min(1),
    versionDigest: ResourceDigestSchema,
  })
  .strict();

/** Immutable plugin package version. */
export const PluginVersionRecordSchema = z
  .object({
    createdAt: z.string().min(1),
    digest: ResourceDigestSchema,
    digestFormat: z.literal(OPENKIT_TREE_DIGEST_FORMAT),
    entryId: ResourceCatalogIdSchema,
    members: z.array(PluginMemberRecordSchema),
    provenance: z
      .object({
        sourceCommit: z.string().min(1).nullable().default(null),
        uploadedSourceId: z.string().min(1).nullable().default(null),
      })
      .strict(),
    publisherLabel: z.string().min(1).nullable().default(null),
  })
  .strict();

/** Workspace plugin catalog entry. */
export const PluginEntryRecordSchema = z
  .object({
    availability: z.enum(['available', 'removed']),
    description: z.string().min(1).nullable().default(null),
    displayName: z.string().min(1),
    id: ResourceCatalogIdSchema,
  })
  .strict();

/** Current Workspace installation of one plugin version. */
export const PluginInstallationRecordSchema = z
  .object({
    memberOverrides: z.array(PluginMemberRecordSchema).default([]),
    pluginId: ResourceCatalogIdSchema,
    selectedPackageKeys: z.array(z.string().min(1)),
    versionDigest: ResourceDigestSchema,
  })
  .strict();

/** One owner-scope catalog document. */
export const ResourceCatalogDocumentSchema = z
  .object({
    connectors: ConnectorCatalogSchema.optional(),
    lightApps: LightAppDefinitionCatalogSchema.default({ entries: [], pins: [], versions: [] }),
    mcp: z
      .object({
        bindings: z.array(McpBindingRecordSchema).default([]),
        disabledServerIds: z.array(ResourceCatalogIdSchema).default([]),
        entries: z.array(McpEntryRecordSchema).default([]),
        versions: z.array(McpConfigVersionRecordSchema).default([]),
      })
      .strict(),
    plugins: z
      .object({
        entries: z.array(PluginEntryRecordSchema).default([]),
        installations: z.array(PluginInstallationRecordSchema).default([]),
        versions: z.array(PluginVersionRecordSchema).default([]),
      })
      .strict(),
    /** Latest admission Audit event ID stamped per published Supply target. */
    publicationAuditRefs: z.record(CatalogTargetKeySchema, AuditEventIdSchema).optional(),
    revision: z.number().int().nonnegative(),
    scope: z.enum(['workspace', 'server']),
    schemaVersion: z.literal(1),
    skills: z
      .object({
        candidates: z.array(SkillCandidateRecordSchema).default([]),
        entries: z.array(SkillEntryRecordSchema).default([]),
        pins: z.array(SkillPinRecordSchema).default([]),
        versions: z.array(SkillVersionRecordSchema).default([]),
      })
      .strict(),
  })
  .strict();

// Same-owner catalog rewrites retain descriptive additions; executable and credential subtrees remain exact.
const CatalogProducerReaderSchema = CatalogProducerSchema.passthrough();
const ResourceInventoryEntryReaderSchema = ResourceInventoryEntrySchema.passthrough();
const SkillVersionRecordReaderSchema = SkillVersionRecordSchema.safeExtend({
  inventory: z.array(ResourceInventoryEntryReaderSchema),
  producer: CatalogProducerReaderSchema,
  provenance: SkillVersionRecordSchema.shape.provenance.passthrough(),
}).passthrough();
const SkillCandidateRecordReaderSchema = SkillCandidateRecordSchema.safeExtend({
  decision: SkillCandidateRecordSchema.shape.decision
    .removeDefault()
    .unwrap()
    .safeExtend({ actor: CatalogProducerReaderSchema })
    .passthrough()
    .nullable()
    .default(null),
  producer: CatalogProducerReaderSchema,
  submitter: CatalogProducerReaderSchema.nullable().default(null),
}).passthrough();
const PluginMemberRecordReaderSchema = PluginMemberRecordSchema.passthrough();
const PluginVersionRecordReaderSchema = PluginVersionRecordSchema.safeExtend({
  members: z.array(PluginMemberRecordReaderSchema),
  provenance: PluginVersionRecordSchema.shape.provenance.passthrough(),
}).passthrough();
const PluginInstallationRecordReaderSchema = PluginInstallationRecordSchema.safeExtend({
  memberOverrides: z.array(PluginMemberRecordReaderSchema).default([]),
}).passthrough();
const McpConfigVersionRecordReaderSchema = McpConfigVersionRecordSchema.safeExtend({
  provenance: McpConfigVersionRecordSchema.shape.provenance.passthrough(),
}).passthrough();
const McpBindingRecordReaderSchema = z
  .object({
    ...McpBindingRecordSchema.shape,
    personActions: McpPersonActionsReaderSchema.optional(),
  })
  .passthrough()
  .superRefine((binding, context) => {
    // Retired authority is not descriptive extension content.
    for (const field of ['approvalRequiredTools', 'deniedTools']) {
      if (Object.hasOwn(binding, field))
        context.addIssue({
          code: 'custom',
          path: [field],
          message: 'MCP permissions belong to Policy statements.',
        });
    }
  });
const McpBindingRecordViewSchema = z
  .object({
    ...McpBindingRecordSchema.shape,
    personActions: McpPersonActionsViewSchema.optional(),
  })
  .strip();

/** Retained catalog reader preserving owned descriptive history while keeping effect declarations exact. */
export const ResourceCatalogDocumentReaderSchema = ResourceCatalogDocumentSchema.extend({
  connectors: ConnectorCatalogSchema.safeExtend({
    entries: z.array(ConnectorEntrySchema.passthrough()),
    versions: z.array(ConnectorVersionSchema.passthrough()),
  })
    .passthrough()
    .optional(),
  lightApps: LightAppDefinitionCatalogSchema.safeExtend({
    entries: z.array(LightAppDefinitionEntryRecordSchema.passthrough()).default([]),
    pins: z.array(LightAppDefinitionPinRecordSchema.passthrough()).default([]),
    versions: z
      .array(
        LightAppDefinitionVersionRecordSchema.safeExtend({
          producer: CatalogProducerReaderSchema,
        }).passthrough()
      )
      .default([]),
  })
    .passthrough()
    .default({ entries: [], pins: [], versions: [] }),
  skills: ResourceCatalogDocumentSchema.shape.skills
    .safeExtend({
      candidates: z.array(SkillCandidateRecordReaderSchema).default([]),
      entries: z.array(SkillEntryRecordSchema.passthrough()).default([]),
      pins: z.array(SkillPinRecordSchema.passthrough()).default([]),
      versions: z.array(SkillVersionRecordReaderSchema).default([]),
    })
    .passthrough(),
  plugins: ResourceCatalogDocumentSchema.shape.plugins
    .safeExtend({
      entries: z.array(PluginEntryRecordSchema.passthrough()).default([]),
      installations: z.array(PluginInstallationRecordReaderSchema).default([]),
      versions: z.array(PluginVersionRecordReaderSchema).default([]),
    })
    .passthrough(),
  mcp: ResourceCatalogDocumentSchema.shape.mcp
    .extend({
      bindings: z.array(McpBindingRecordReaderSchema).default([]),
      entries: z.array(McpEntryRecordSchema.passthrough()).default([]),
      versions: z.array(McpConfigVersionRecordReaderSchema).default([]),
    })
    .passthrough(),
})
  .passthrough()
  .superRefine((value, context) => {
    if (mcpCatalogContainsRawSecret(value)) {
      context.addIssue({
        code: 'custom',
        message: 'Resource catalogs must not contain raw-secret-shaped strings.',
      });
    }
    for (const [index, version] of value.mcp.versions.entries()) {
      if (digestMcpConfig(version.declaration, version.packageRootDigest) !== version.digest) {
        context.addIssue({
          code: 'custom',
          message: 'Retained MCP configuration digest mismatch.',
          path: ['mcp', 'versions', index, 'digest'],
        });
      }
    }
  });

/** Known catalog projection for public and effect consumers; retained annotations stay at the owner. */
export const ResourceCatalogDocumentViewSchema = ResourceCatalogDocumentSchema.extend({
  connectors: ConnectorCatalogSchema.safeExtend({
    entries: z.array(ConnectorEntrySchema.strip()),
    versions: z.array(ConnectorVersionSchema.strip()),
  })
    .strip()
    .optional(),
  lightApps: LightAppDefinitionCatalogSchema.safeExtend({
    entries: z.array(LightAppDefinitionEntryRecordSchema.strip()).default([]),
    pins: z.array(LightAppDefinitionPinRecordSchema.strip()).default([]),
    versions: z
      .array(
        LightAppDefinitionVersionRecordSchema.safeExtend({
          producer: CatalogProducerSchema.strip(),
        }).strip()
      )
      .default([]),
  })
    .strip()
    .default({ entries: [], pins: [], versions: [] }),
  skills: ResourceCatalogDocumentSchema.shape.skills
    .safeExtend({
      candidates: z
        .array(
          SkillCandidateRecordSchema.safeExtend({
            decision: SkillCandidateRecordSchema.shape.decision
              .removeDefault()
              .unwrap()
              .safeExtend({ actor: CatalogProducerSchema.strip() })
              .strip()
              .nullable()
              .default(null),
            producer: CatalogProducerSchema.strip(),
            submitter: CatalogProducerSchema.strip().nullable().default(null),
          }).strip()
        )
        .default([]),
      entries: z.array(SkillEntryRecordSchema.strip()).default([]),
      pins: z.array(SkillPinRecordSchema.strip()).default([]),
      versions: z
        .array(
          SkillVersionRecordSchema.safeExtend({
            inventory: z.array(ResourceInventoryEntrySchema.strip()),
            producer: CatalogProducerSchema.strip(),
            provenance: SkillVersionRecordSchema.shape.provenance.strip(),
          }).strip()
        )
        .default([]),
    })
    .strip(),
  plugins: ResourceCatalogDocumentSchema.shape.plugins
    .safeExtend({
      entries: z.array(PluginEntryRecordSchema.strip()).default([]),
      installations: z
        .array(
          PluginInstallationRecordSchema.safeExtend({
            memberOverrides: z.array(PluginMemberRecordSchema.strip()).default([]),
          }).strip()
        )
        .default([]),
      versions: z
        .array(
          PluginVersionRecordSchema.safeExtend({
            members: z.array(PluginMemberRecordSchema.strip()),
            provenance: PluginVersionRecordSchema.shape.provenance.strip(),
          }).strip()
        )
        .default([]),
    })
    .strip(),
  mcp: ResourceCatalogDocumentSchema.shape.mcp
    .extend({
      bindings: z.array(McpBindingRecordViewSchema).default([]),
      entries: z.array(McpEntryRecordSchema.strip()).default([]),
      versions: z
        .array(
          McpConfigVersionRecordSchema.safeExtend({
            provenance: McpConfigVersionRecordSchema.shape.provenance.strip(),
          }).strip()
        )
        .default([]),
    })
    .strip(),
}).strip();

/** Empty catalog used when a scope has never published resources. */
export const EMPTY_RESOURCE_CATALOG = ResourceCatalogDocumentSchema.parse({
  mcp: { bindings: [], entries: [], versions: [] },
  plugins: { entries: [], installations: [], versions: [] },
  revision: 0,
  scope: 'workspace',
  schemaVersion: 1,
  skills: { candidates: [], entries: [], pins: [], versions: [] },
});

/** Required feature gating the portable Skill/MCP/plugin catalog projection. */
export const AGENT_RESOURCE_CATALOG_FEATURE = 'agent.resource-catalog.v1' as const;

/** One retained Skill tree file in a portable payload. */
export const PortableCatalogTreeFileSchema = z
  .object({
    contentBase64: z.string().optional(),
    executable: z.boolean().optional(),
    kind: z.enum(['directory', 'file']),
    path: z.string().min(1),
  })
  .strict();

/** Historical Skill entry without a live default or pin. */
export const PortableSkillEntrySchema = z
  .object({
    availability: z.enum(['available', 'removed']),
    description: z.string().min(1).nullable(),
    displayName: z.string().min(1),
    id: ResourceCatalogIdSchema,
    sourceCurrentDigest: ResourceDigestSchema.nullable(),
  })
  .strict();

/** Historical Light App definition identity without target selection authority. */
export const PortableLightAppDefinitionEntrySchema = LightAppDefinitionEntryRecordSchema.omit({
  currentDigest: true,
}).extend({ sourceCurrentDigest: ResourceDigestSchema.nullable() });

/** MCP version metadata that cannot reconstruct a runnable declaration. */
export const PortableMcpVersionSchema = z
  .object({
    contentUnavailable: z.literal(true),
    createdAt: z.string().min(1),
    digest: ResourceDigestSchema,
    digestFormat: z.literal('openkit-mcp-config-v1'),
    entryId: ResourceCatalogIdSchema,
    pluginVersionDigest: ResourceDigestSchema.nullable(),
    provenance: z
      .object({
        pluginMemberKey: z.string().min(1).nullable(),
        sourceCommit: z.string().min(1).nullable(),
        uploadedSourceId: z.string().min(1).nullable(),
      })
      .strict(),
    publisherLabel: z.string().min(1).nullable(),
  })
  .strict();

/** Strict whitelist projection of one Workspace resource catalog. */
export const PortableAgentResourceCatalogSchema = z
  .object({
    lightApps: z
      .object({
        entries: z.array(PortableLightAppDefinitionEntrySchema),
        pins: z.array(LightAppDefinitionPinRecordSchema),
        versions: z.array(LightAppDefinitionVersionRecordSchema),
      })
      .strict()
      .default({ entries: [], pins: [], versions: [] }),
    mcp: z
      .object({
        entries: z.array(McpEntryRecordSchema.omit({ currentVersionDigest: true })),
        versions: z.array(PortableMcpVersionSchema),
      })
      .strict(),
    plugins: z
      .object({
        entries: z.array(PluginEntryRecordSchema),
        versions: z.array(PluginVersionRecordSchema),
      })
      .strict(),
    schemaVersion: z.literal(1),
    skills: z
      .object({
        candidates: z.array(SkillCandidateRecordSchema),
        entries: z.array(PortableSkillEntrySchema),
        pins: z.array(SkillPinRecordSchema),
        versions: z.array(SkillVersionRecordSchema),
      })
      .strict(),
  })
  .strict();

/** One retained Skill tree keyed by catalog identity. */
export const PortableSkillPayloadSchema = z
  .object({
    digest: ResourceDigestSchema,
    entryId: ResourceCatalogIdSchema,
    tree: z.array(PortableCatalogTreeFileSchema).min(1),
  })
  .strict();

/** Parsed resource catalog document. */
export type ResourceCatalogDocument = z.infer<typeof ResourceCatalogDocumentViewSchema>;
/** Parsed reusable Light App definition entry. */
export type LightAppDefinitionEntryRecord = z.infer<typeof LightAppDefinitionEntryRecordSchema>;
/** Parsed immutable Light App template revision. */
export type LightAppDefinitionVersionRecord = z.infer<typeof LightAppDefinitionVersionRecordSchema>;
/** Parsed future-use template pin. */
export type LightAppDefinitionPinRecord = z.infer<typeof LightAppDefinitionPinRecordSchema>;

/** Parsed Skill entry. */
export type SkillEntryRecord = z.infer<typeof SkillEntryRecordSchema>;
/** Parsed Skill version. */
export type SkillVersionRecord = z.infer<typeof SkillVersionRecordSchema>;
/** Parsed Skill candidate. */
export type SkillCandidateRecord = z.infer<typeof SkillCandidateRecordSchema>;
/** Authenticated decision lineage supplied before publication. */
export type SkillCandidateDecisionContext = NonNullable<SkillCandidateRecord['decision']>;
/** Parsed catalog producer. */
export type CatalogProducer = z.infer<typeof CatalogProducerSchema>;
/** Parsed MCP transport declaration. */
export type McpValidatedDeclaration = z.infer<typeof McpValidatedDeclarationSchema>;
/** Parsed MCP configuration version. */
export type McpConfigVersionRecord = z.infer<typeof McpConfigVersionRecordSchema>;
/** Parsed MCP binding. */
export type McpBindingRecord = z.infer<typeof McpBindingRecordViewSchema>;
/** Parsed plugin version. */
export type PluginVersionRecord = z.infer<typeof PluginVersionRecordSchema>;
/** Parsed plugin installation. */
export type PluginInstallationRecord = z.infer<typeof PluginInstallationRecordSchema>;
/** Parsed portable catalog projection. */
export type PortableAgentResourceCatalog = z.infer<typeof PortableAgentResourceCatalogSchema>;
/** Parsed retained Skill payload. */
export type PortableSkillPayload = z.infer<typeof PortableSkillPayloadSchema>;
/** Parsed portable Skill tree file. */
export type PortableCatalogTreeFile = z.infer<typeof PortableCatalogTreeFileSchema>;

/** Parses owned catalog history for a same-scope read or rewrite; effect/public projections select known fields. */
export function parseResourceCatalogDocument(input: unknown): ResourceCatalogDocument {
  return ResourceCatalogDocumentReaderSchema.parse(input);
}

/** Parses one portable Workspace catalog projection. */
export function parsePortableAgentResourceCatalog(input: unknown): PortableAgentResourceCatalog {
  return PortableAgentResourceCatalogSchema.parse(input);
}

/** Parses one retained Skill payload. */
export function parsePortableSkillPayload(input: unknown): PortableSkillPayload {
  return PortableSkillPayloadSchema.parse(input);
}
