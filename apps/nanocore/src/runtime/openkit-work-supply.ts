/** Policy candidate validation reads this metadata without loading native execution or composition. */

import { createHash } from 'node:crypto';
import {
  AdmitExternalTriggerRequestSchema,
  assertOperationNames,
  EXTERNAL_TRIGGER_OPERATION_DEFINITIONS,
  KNOWLEDGE_OPERATION_DEFINITIONS,
  KnowledgeAskRequestSchema,
  KnowledgeTellRequestSchema,
  operationToolName,
} from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import {
  ArtifactMediaTypeSchema,
  GoalEntryCommandSchema,
  MAX_ARTIFACT_FILE_BYTES,
  MaterialIdSchema,
  RequestIdSchema,
  UserInputQuestionsSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { SOURCE_PREVIEW_LIMITS, SOURCE_READ_LIMITS } from '../context/bounded-source-view.js';
import { OperationError } from '../operation-error-core.js';
import { formatToolInputError, modelToolInputSchema } from '../tool-input.js';
import { OPENKIT_WORK_MCP_ID } from './built-in-tool-servers.js';

const MAX_WORK_SOURCE_SEARCH_LIMIT = 20;

const formatWholeNumber = (value: number): string =>
  String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** Reserved built-in Worker MCP server supplied to every worker AgentSession. */

/** Non-secret question arguments validated before Pending publication. */
export const WorkRequestInputArgsSchema = z
  .object({
    requestId: RequestIdSchema,
    prompt: z.string().min(1),
    questions: UserInputQuestionsSchema,
  })
  .strip();

/** Bounded model metadata; scope, digest, bytes and physical target remain trusted. */
export const WorkSubmitArtifactArgsSchema = z
  .object({
    requestId: z
      .string()
      .min(1)
      .max(128)
      .refine((value) => !value.startsWith('import-lineage:'), {
        message: 'requestId uses reserved imported-history proof',
      }),
    path: z.string().min(1).max(4096),
    kind: z.enum(['report', 'diff', 'file', 'summary']),
    title: z.string().min(1),
    mediaType: ArtifactMediaTypeSchema,
    materialProposal: z
      .object({
        materialId: MaterialIdSchema,
        baseRevisionId: z.string().min(1),
        baseContentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      })
      .strict()
      .optional(),
  })
  .strip();

/** Selected-package source ranges with representation-bound cursors. */
export const WorkReadSourceArgsSchema = z
  .object({
    path: z.string().min(1).max(4096),
    mode: z.enum(['preview', 'read']).default('preview'),
    cursor: z
      .object({
        version: z.literal(1),
        mode: z.literal('read'),
        binding: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        range: z
          .object({
            start: z.number().int().nonnegative().safe(),
            end: z.number().int().nonnegative().safe(),
          })
          .strip(),
      })
      .strip()
      .optional(),
  })
  .strip()
  .refine((args) => !args.cursor || args.mode === 'read', { path: ['cursor'] });

/** Bounded search within one selected source representation. */
export const WorkSearchSourceArgsSchema = z
  .object({
    path: z.string().min(1).max(4096),
    mode: z.enum(['lexical', 'exact', 'regex']).default('lexical'),
    query: z.string().min(1).max(4096),
    limit: z.number().int().min(1).max(MAX_WORK_SOURCE_SEARCH_LIMIT).default(10),
  })
  .strip();

export const WorkListPeersArgsSchema = z.object({}).strip();
/** One selected image or PDF page, with bounded optional crop. */
export const WorkViewSourceArgsSchema = z
  .object({
    path: z.string().min(1).max(4096),
    page: z.number().int().positive().safe().optional(),
    crop: z
      .object({
        left: z.number().int().nonnegative().safe(),
        top: z.number().int().nonnegative().safe(),
        width: z.number().int().positive().safe(),
        height: z.number().int().positive().safe(),
      })
      .strip()
      .optional(),
  })
  .strip();
/** Opaque current-Turn peer handle with bounded history pagination. */
export const WorkReadPeerArgsSchema = z
  .object({
    handle: z.string().min(1),
    cursor: z
      .string()
      .regex(/^(0|[1-9]\d*)$/)
      .default('0'),
    limit: z.number().int().min(1).max(50).default(20),
  })
  .strip();

/** Worker Goal board tool inputs: Goal and card identity are bound by Core from the Worker's Turn. */
export const WorkGoalReadArgsSchema = z.object({}).strip();
export const WorkGoalGraphArgsSchema = z
  .object({
    cardId: z.string().min(1).max(160).optional(),
  })
  .strip();
export const WorkGoalEntryAddArgsSchema = z
  .object({
    requestId: RequestIdSchema,
    entry: GoalEntryCommandSchema,
  })
  .strip();
export const WorkGoalCardProposeArgsSchema = z
  .object({
    requestId: RequestIdSchema,
    description: z.string().trim().min(1).max(16_000),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(16_000)).max(50).optional(),
    line: z.string().trim().min(1).max(120).nullable().optional(),
    labels: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    parentCardId: z.string().min(1).max(160).nullable().optional(),
    dependsOn: z.array(z.string().min(1).max(160)).max(50).optional(),
  })
  .strip();

/** Shared model-input schemas for built-in operation Tools offered on openkit-work. */
export const WorkEventAdmitArgsSchema = AdmitExternalTriggerRequestSchema.omit({
  workspaceId: true,
  threadId: true,
  turnId: true,
});
export const WorkKnowledgeAskArgsSchema = KnowledgeAskRequestSchema.omit({ workspaceId: true });
export const WorkKnowledgeTellArgsSchema = KnowledgeTellRequestSchema.omit({
  workspaceId: true,
  requestId: true,
});

/** Reads the arguments of a call, and names the fields that do not fit. */
export function parseToolArguments<T>(schema: z.ZodType<T>, value: unknown): T {
  const { success, data, error } = schema.safeParse(value);
  if (success) return data;
  throw new OperationError('invalid_request', formatToolInputError(error), 400);
}

/** Canonical built-in Work contracts; their schemas ignore inert additive input members. */
export const OPENKIT_WORK_TOOL_DEFINITIONS = [
  {
    name: 'automation.event-admit',
    description: EXTERNAL_TRIGGER_OPERATION_DEFINITIONS['automation.event-admit'].description,
    inputSchema: modelToolInputSchema(WorkEventAdmitArgsSchema),
  },
  ...(['knowledge.ask', 'knowledge.tell'] as const).map((id) => ({
    name: id,
    description: KNOWLEDGE_OPERATION_DEFINITIONS[id].description,
    inputSchema: modelToolInputSchema(
      id === 'knowledge.ask' ? WorkKnowledgeAskArgsSchema : WorkKnowledgeTellArgsSchema
    ),
  })),
  {
    name: 'work.input.request',
    description:
      'Ask the responsible user one or more non-secret questions. The answer arrives on a later Turn. Recording the question is the result of this call.',
    inputSchema: modelToolInputSchema(WorkRequestInputArgsSchema),
  },
  {
    name: 'work.peer.list',
    description:
      'List other participants currently in your Sandbox through opaque handles valid only within this Turn. Thread metadata requires current read access.',
    inputSchema: modelToolInputSchema(WorkListPeersArgsSchema),
  },
  {
    name: 'work.peer.read',
    description:
      'Read recent product Turns and Items for one current peer. Results are newest first; use nextCursor for older records. This does not control or change the peer.',
    inputSchema: modelToolInputSchema(WorkReadPeerArgsSchema),
  },
  {
    name: 'work.source.read',
    description: `Preview or read one selected source or Knowledge page from this Turn Context Package. Use its exact sourceFiles or knowledgeSelections packagePath as path. Current source access is checked for each call. A Knowledge page is read at the selected commit while that page still exists, is open, is not marked sensitive, and what it cites is still readable. A page that was deleted or closed since is refused. Preview is at most ${SOURCE_PREVIEW_LIMITS.bytes} UTF-8 bytes or ${SOURCE_PREVIEW_LIMITS.lines} lines; read is at most ${SOURCE_READ_LIMITS.bytes} bytes or ${SOURCE_READ_LIMITS.lines} lines, also bounded by the complete result envelope. Continue with mode read and the returned cursor. EOF describes the named representation only; PDF coverage may be incomplete. No host path or unselected source is accepted.`,
    inputSchema: modelToolInputSchema(WorkReadSourceArgsSchema),
  },
  {
    name: 'work.source.search',
    description: `Search the text layer of one PDF selected by its exact source inventory packagePath. Use lexical, exact or line-bounded regex mode. At most ${MAX_WORK_SOURCE_SEARCH_LIMIT} bounded snippets return original identity, representation digest, processor and page coordinates. Partial text-layer coverage cannot prove absence in images or unprocessed pages. No unselected source or host path is accepted.`,
    inputSchema: modelToolInputSchema(WorkSearchSourceArgsSchema),
  },
  {
    name: 'work.source.view',
    description:
      'View one selected PNG/JPEG image or one explicitly selected PDF page as a bounded JPEG. Use the exact source inventory packagePath. PDF requires a one-based page; image inputs must omit page. Optional crop uses integer original-image pixels or rotated selected-page raster pixels at 72 dpi. Result text identifies the original, page, crop, processor and delivered JPEG digest; the image is a standard MCP image block. Current access is checked again before disclosure. No host path, URL or unselected source is accepted.',
    inputSchema: modelToolInputSchema(WorkViewSourceArgsSchema),
  },
  {
    name: 'work.artifact.submit',
    description: `Submit one finished file from an eligible output root. Before writing, choose one of the exact eligible roots appended to this Tool description and write the file inside it. Finish writing first. Success returns the durable Artifact id; correction or a new file version uses a new requestId. Any file media type and exact binary bytes are admitted up to ${formatWholeNumber(MAX_ARTIFACT_FILE_BYTES)} bytes per file. Material proposals separately require their supported UTF-8 text format. A file that you wrote is not in the file list of the Workspace until this Tool returned its artifactId. Say that a file was saved in the Workspace only after that.`,
    inputSchema: modelToolInputSchema(WorkSubmitArtifactArgsSchema),
  },
  {
    name: 'work.goal.read',
    description:
      'Read the current Goal board projection for the Goal this Task belongs to (cards, derived execution statuses, blockers, and requests readable to this Worker).',
    inputSchema: modelToolInputSchema(WorkGoalReadArgsSchema),
  },
  {
    name: 'work.goal.graph',
    description:
      'Query blockers, ancestors, descendants, and replacement chain for your card (or another card ID on the same Goal).',
    inputSchema: modelToolInputSchema(WorkGoalGraphArgsSchema),
  },
  {
    name: 'work.goal.entry.add',
    description:
      'Add a typed card entry (note, decision, review, measurement, or summary) to your own card Thread. Core binds goalId, cardId, threadId, and turnId from your Task and refuses self-acceptance.',
    inputSchema: modelToolInputSchema(WorkGoalEntryAddArgsSchema),
  },
  {
    name: 'work.goal.card.propose',
    description:
      'Propose a new card on this Goal for review. Core always records Worker-proposed cards with disposition proposed; proposed cards never start until accepted by someone responsible.',
    inputSchema: modelToolInputSchema(WorkGoalCardProposeArgsSchema),
  },
] as const;

assertOperationNames(OPENKIT_WORK_TOOL_DEFINITIONS.map((tool) => tool.name));

/** MCP names are one mechanical projection of the canonical Work contracts. */
export const OPENKIT_WORK_TOOLS = OPENKIT_WORK_TOOL_DEFINITIONS.map((tool) => ({
  ...tool,
  name: operationToolName(tool.name),
}));

/** Digest binds selected supply to the exact built-in tool schema. */
export const OPENKIT_WORK_CATALOG_DIGEST = `sha256:${createHash('sha256').update(JSON.stringify(OPENKIT_WORK_TOOLS)).digest('hex')}`;

/** Returns the supply entry appended to every worker package. */
export function createOpenkitWorkMcpSupply(): AgentEnvironmentPackage['supply']['mcpServers'][number] {
  return {
    id: OPENKIT_WORK_MCP_ID,
    bindingRevision: null,
    bindingScope: null,
    componentVersionDigest: null,
    lineage: { pluginMemberKey: null, pluginVersionDigest: null },
    catalogDigest: OPENKIT_WORK_CATALOG_DIGEST,
    allowedTools: OPENKIT_WORK_TOOLS.map((tool) => tool.name),
    schemaPolicy: 'pinned',
    pinnedSchemaSnapshotId: null,
  };
}
