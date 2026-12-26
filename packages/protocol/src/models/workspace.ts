import { z } from 'zod';
import { DeploymentIdSchema, WorkspaceIdSchema } from '../common/ids.js';
import { TimestampSchema } from '../common/timestamps.js';
import { AgentSchema } from './agent.js';
import { KnowledgeNotebookPageSchema, ModelRefSchema, SkillRefSchema } from './knowledge.js';

/**
 * Product-visible workspace kind.
 */
export const WorkspaceKindSchema = z.enum([
  'code',
  'content',
  'personal-ops',
  'research',
  'operations',
  'general',
  'personal',
]);

/**
 * Pages the caller can list. Null means the number is not known now.
 * A stored snapshot keeps its own number and does not use this member.
 */
export const KnowledgeEntryCountSchema = z
  .number()
  .int()
  .nonnegative()
  .nullable()
  .describe('Null means the number is not known now.');

/**
 * Aggregate counts exposed on workspace list/detail payloads.
 */
export const WorkspaceCountsSchema = z.object({
  threadCount: z.number().int().nonnegative(),
  artifactCount: z.number().int().nonnegative(),
  knowledgeEntryCount: KnowledgeEntryCountSchema,
});

/**
 * Lineage recorded when a workspace was imported from an export manifest.
 */
export const WorkspaceImportedFromSchema = z.object({
  sourceDeploymentId: DeploymentIdSchema,
  sourceWorkspaceId: WorkspaceIdSchema,
  exportCreatedAt: TimestampSchema,
  manifestDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

/**
 * Thin product-facing workspace record.
 */
export const WorkspaceRecordSchema = z
  .object({
    id: WorkspaceIdSchema,
    name: z.string().min(1),
    kind: WorkspaceKindSchema,
    status: z.enum(['active', 'archived']),
    counts: WorkspaceCountsSchema,
    importedFrom: WorkspaceImportedFromSchema.optional(),
    /** Present while the Workspace refuses Channels. */
    channels: z.literal('off').optional(),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
  })
  .strict();

/**
 * Separately fetched workspace resources owned by a workspace.
 */
export const WorkspaceResourcesSchema = z.object({
  knowledge: z.array(KnowledgeNotebookPageSchema),
  skills: z.array(SkillRefSchema),
  agents: z.array(AgentSchema),
  models: z.array(ModelRefSchema),
});

/**
 * Summary form for workspace listings.
 */
export const WorkspaceSummarySchema = WorkspaceRecordSchema;
