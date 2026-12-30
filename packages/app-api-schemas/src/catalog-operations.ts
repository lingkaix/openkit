import { ArtifactSchema, ResourceCandidateIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';
import {
  CatalogMutationResponseSchema,
  CreateMcpConfigRequestSchema,
  CreateMcpConfigResponseSchema,
  DecideSkillCandidateRequestSchema,
  DiffSkillVersionsResponseSchema,
  GetWorkspaceCatalogResponseSchema,
  ImportPluginRequestSchema,
  ImportPluginResponseSchema,
  ImportSkillRequestSchema,
  ImportSkillResponseSchema,
  ListMcpCatalogResponseSchema,
  ListPluginCatalogResponseSchema,
  ListSkillCatalogResponseSchema,
  ListSkillVersionsResponseSchema,
  McpBindingMutationResponseSchema,
  ReadSkillContentResponseSchema,
  ReadSkillVersionResponseSchema,
  RemoveSkillRequestSchema,
  SelectMcpVersionRequestSchema,
  SelectSkillVersionRequestSchema,
  SetSkillPinRequestSchema,
  SkillCandidateResponseSchema,
  SubmitSkillCandidateRequestSchema,
  UpdateMcpBindingRequestSchema,
} from './resource-catalog.js';

/** Public credentials retain current Workspace admission and administrator eligibility. */
const credentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
] as const;

/** One exact retained Artifact alternative; the addressed Workspace owns its source and destination. */
const candidateInput = SubmitSkillCandidateRequestSchema.omit({ tree: true })
  .safeExtend({
    workspaceId: WorkspaceIdSchema,
    skillId: z.string().min(1),
    tree: SubmitSkillCandidateRequestSchema.shape.tree.optional(),
    artifact: z
      .object({
        artifactId: ArtifactSchema.shape.id,
        version: ArtifactSchema.shape.version,
        contentDigest: ArtifactSchema.shape.contentDigest,
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((input) => (input.tree === undefined) !== (input.artifact === undefined), {
    message: 'Supply exactly one inline tree or retained Artifact selection.',
  });

/** Catalog declarations reuse native payloads and closed admission strategies. */
export const CATALOG_OPERATION_DEFINITIONS = {
  'catalog.read': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read the selected Workspace resource catalog.',
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: GetWorkspaceCatalogResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-list': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List the selected Workspace Skill entries.',
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: ListSkillCatalogResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-import': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 201,
    description: 'Import immutable Skill supply into the selected Workspace.',
    inputSchema: ImportSkillRequestSchema.safeExtend({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: ImportSkillResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-version-list': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List immutable Skill versions and original provenance.',
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema, skillId: z.string().min(1) }).strict(),
    outputSchema: ListSkillVersionsResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-update-check': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Check an immutable Skill version against its source without changing catalog selection.',
    inputSchema: z
      .object({
        workspaceId: WorkspaceIdSchema,
        skillId: z.string().min(1),
        digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      })
      .strict(),
    outputSchema: z
      .object({
        status: z.enum(['changed', 'unchanged', 'unavailable']),
        digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        sourceCommit: z.string().min(1).nullable(),
        observedDigest: z
          .string()
          .regex(/^sha256:[a-f0-9]{64}$/)
          .nullable(),
        observedCommit: z.string().min(1).nullable(),
      })
      .strict(),
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-version-read': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one immutable Skill version and original provenance.',
    inputSchema: z
      .object({
        workspaceId: WorkspaceIdSchema,
        skillId: z.string().min(1),
        digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      })
      .strict(),
    outputSchema: ReadSkillVersionResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-content-read': {
    remoteMcp: 'native',
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read exact file bytes from a verified retained Skill version.',
    inputSchema: z
      .object({
        workspaceId: WorkspaceIdSchema,
        skillId: z.string().min(1),
        digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        path: z.string().min(1),
      })
      .strict(),
    outputSchema: ReadSkillContentResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-diff': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Compare exact inventories of two verified retained Skill versions.',
    inputSchema: z
      .object({
        workspaceId: WorkspaceIdSchema,
        skillId: z.string().min(1),
        baseDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        candidateDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      })
      .strict(),
    outputSchema: DiffSkillVersionsResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-remove': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Block future Skill selection while retaining historical bytes and lineage.',
    inputSchema: RemoveSkillRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      skillId: z.string().min(1).max(255),
    }).strict(),
    outputSchema: CatalogMutationResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-purge': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Purge exact Skill bytes only after complete current retention admission.',
    inputSchema: RemoveSkillRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      skillId: z.string().min(1).max(255),
      digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    }).strict(),
    outputSchema: CatalogMutationResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-candidate-submit': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 201,
    description: 'Submit a Skill candidate against its base digest.',
    inputSchema: candidateInput,
    outputSchema: SkillCandidateResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-candidate-decide': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Decide a Skill candidate with catalog revision admission.',
    inputSchema: DecideSkillCandidateRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      candidateId: ResourceCandidateIdSchema,
    }).strict(),
    outputSchema: CatalogMutationResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-candidate-withdraw': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Withdraw a proposed Skill candidate submitted by the current actor.',
    inputSchema: RemoveSkillRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      candidateId: z.string().min(1),
    }).strict(),
    outputSchema: CatalogMutationResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-select': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Select the default immutable Skill version.',
    inputSchema: SelectSkillVersionRequestSchema.safeExtend({
      digest: SelectSkillVersionRequestSchema.shape.digest.unwrap(),
      workspaceId: WorkspaceIdSchema,
      skillId: z.string().min(1).max(255),
    }).strict(),
    outputSchema: CatalogMutationResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.skill-pin': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Set or remove an immutable Skill pin.',
    inputSchema: SetSkillPinRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      skillId: z.string().min(1).max(255),
    }).strict(),
    outputSchema: CatalogMutationResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.mcp-list': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List redacted MCP catalog entries.',
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: ListMcpCatalogResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.mcp-create': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 201,
    description: 'Create and select immutable MCP configuration supply.',
    inputSchema: CreateMcpConfigRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
    }).strict(),
    outputSchema: CreateMcpConfigResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.mcp-stage-version': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 201,
    description: 'Stage an immutable MCP configuration without changing current selection.',
    inputSchema: CreateMcpConfigRequestSchema.omit({ id: true })
      .safeExtend({
        workspaceId: WorkspaceIdSchema,
        mcpId: z.string().min(1),
      })
      .strict(),
    outputSchema: CreateMcpConfigResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.mcp-remove': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Remove an MCP entry while retaining configuration history and process data.',
    inputSchema: RemoveSkillRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      mcpId: z.string().min(1),
    }).strict(),
    outputSchema: CatalogMutationResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.mcp-select': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Select an immutable MCP configuration version.',
    inputSchema: SelectMcpVersionRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      mcpId: z.string().min(1),
    }).strict(),
    outputSchema: CatalogMutationResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.mcp-binding': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Update the selected MCP binding without disclosing credentials.',
    inputSchema: UpdateMcpBindingRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      mcpId: z.string().min(1),
    }).strict(),
    outputSchema: McpBindingMutationResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.plugin-list': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List installed Agent Plugin entries.',
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: ListPluginCatalogResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
  'catalog.plugin-import': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 201,
    description: 'Import immutable Agent Plugin supply.',
    inputSchema: ImportPluginRequestSchema.safeExtend({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: ImportPluginResponseSchema,
    credentials,
    target: { kind: 'workspace' },
  },
} as const satisfies Record<string, OperationDefinition>;
