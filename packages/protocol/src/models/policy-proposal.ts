import { z } from 'zod';
import { WorkspaceIdSchema } from '../common/ids.js';
import {
  PolicyDigestV1Schema,
  PolicyDocumentV1Schema,
  PolicyWriteProposalV1Schema,
} from './policy-v1.js';

/** Closed Policy revision scope selector (Server or Workspace). */
export const PolicyRevisionScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('server') }),
  z.strictObject({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema }),
]);

/** The whole document contains the exact targets, selectors and audiences submitted for review. */
export const ValidatedPolicyEditSchema = z.strictObject({
  proposed: PolicyDocumentV1Schema,
  rationale: z.string().min(1),
  rollbackSourceRevisionId: PolicyDigestV1Schema.optional(),
});
export type ValidatedPolicyEdit = z.infer<typeof ValidatedPolicyEditSchema>;

/** The private Administration Tool cannot choose a file, principal or generation. */
export const PolicyConfigurationProposalSchema = z
  .object({
    targetFamily: z.literal('policy'),
    targetId: z.literal('server'),
    scope: PolicyRevisionScopeSchema.optional(),
    expectedRevision: PolicyDigestV1Schema,
    reviewContextDigest: PolicyDigestV1Schema.optional(),
    changes: ValidatedPolicyEditSchema,
  })
  .strict();

/** Shared fields of the immutable Configuration candidate. */
export const ConfigurationCandidateFields = {
  kind: z.literal('administration-configuration-candidate'),
  before: z.record(z.string(), z.unknown()),
  after: z.record(z.string(), z.unknown()),
  restartRequired: z.boolean(),
  command: z.literal('administration.configuration.apply'),
  operation: z.literal('update'),
};

/** Server-computed warning retained inside the exact human-confirmed Policy candidate. */
const PolicyConfigurationWarningSchema = z
  .object({
    code: z.literal('mcp_tool_unobserved'),
    workspaceId: WorkspaceIdSchema,
    serverId: z.string().min(1),
    toolName: z.string().min(1),
    message: z.string().min(1),
  })
  .strict();

/** Typed output warning; Policy proposal inputs do not accept this metadata. */
export type PolicyConfigurationWarning = z.infer<typeof PolicyConfigurationWarningSchema>;

/** The context presets active before the first Policy, in retained order. A name never acquires another meaning. */
export const SHIPPED_CONTEXT_PRESETS = [
  'owner-direct',
  'workspace-members',
  'agent-initiated',
] as const;
const ShippedContextPresetSchema = z.enum(SHIPPED_CONTEXT_PRESETS);
export type ShippedContextPreset = z.infer<typeof ShippedContextPresetSchema>;

/** A first candidate names each preset that it keeps or ends. Older candidates may name fewer. */
const ShippedDefaultsSchema = z
  .strictObject({
    kept: z.array(ShippedContextPresetSchema),
    ended: z.array(ShippedContextPresetSchema),
  })
  .refine(
    ({ kept, ended }) =>
      !kept.some((id) => ended.includes(id)) &&
      [kept, ended].every(
        (part) => part.join() === SHIPPED_CONTEXT_PRESETS.filter((id) => part.includes(id)).join()
      ),
    'A shipped preset has one place, in the shipped order.'
  );

/** The retained Policy branch is shared by History acceptance and the App API union. */
export const PolicyConfigurationCandidateSchema = PolicyConfigurationProposalSchema.extend({
  ...ConfigurationCandidateFields,
  policyProposal: PolicyWriteProposalV1Schema,
  reviewContextDigest: PolicyDigestV1Schema,
  originalEdit: ValidatedPolicyEditSchema,
  warnings: z.array(PolicyConfigurationWarningSchema).optional(),
  /** Present exactly while the shipped defaults apply. Core writes it, and no proposal can. */
  shippedDefaults: ShippedDefaultsSchema.optional(),
}).strict();
