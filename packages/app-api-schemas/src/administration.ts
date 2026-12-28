import {
  ArtifactIdSchema,
  LaunchIdSchema,
  PolicyDigestV1Schema,
  PolicyDocumentV1Schema,
  PolicyWriteProposalV1Schema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';

import { SubmitConversationResponseSchema } from './chat-mode.js';
import { PolicyRevisionScopeSchema } from './policy-revisions.js';

/** Request body for one turn in the current user's private administration entry. */
export const SubmitAdministrationConversationRequestSchema = z
  .object({
    input: z.string().min(1),
    logicalModelId: z.string().min(1).optional(),
    requestId: RequestIdSchema,
    threadId: ThreadIdSchema.optional(),
  })
  .strict();

/** Administration conversation response using the shared conversation projection. */
export const SubmitAdministrationConversationResponseSchema = SubmitConversationResponseSchema;

/** Request body for one private administration conversation turn. */
export type SubmitAdministrationConversationRequest = z.infer<
  typeof SubmitAdministrationConversationRequestSchema
>;
/** Response from one private administration conversation turn. */
export type SubmitAdministrationConversationResponse = z.infer<
  typeof SubmitAdministrationConversationResponseSchema
>;

/** Exact immutable catalog candidate identity, never a mutable latest pointer. */
export const ConfigurationCandidateRefSchema = z
  .object({
    artifactId: ArtifactIdSchema,
    artifactVersion: z.literal(1),
    contentDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict();

/** Bounded catalog draft; the target's registered configuration schema validates changes. */
const CatalogConfigurationProposalSchema = z
  .object({
    targetFamily: z.enum(['gateway', 'provider']),
    targetId: z.string().min(1),
    expectedRevision: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    changes: z.record(z.string(), z.unknown()),
  })
  .strict();

/** Exact retained terminal Turn; NanoCore verifies its audience and immutable AEP lineage. */
export const ConfigurationGitFailureRefSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
  })
  .strict();

/** Only existing REST Git-read rules are eligible; endpoint and authority fields are absent. */
export const WorkerGitReadConfigurationProposalSchema = z
  .object({
    targetFamily: z.literal('agent'),
    targetId: z.string().min(1),
    expectedRevision: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    failure: ConfigurationGitFailureRefSchema,
    changes: z
      .object({
        networkGrantId: z.string().min(1),
        rules: z
          .array(
            z
              .object({
                method: z.enum(['GET', 'POST']),
                path: z.string().startsWith('/').min(1),
              })
              .strict()
          )
          .min(1),
      })
      .strict(),
  })
  .strict();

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

/** Closed registered target families admitted by the configuration proposal owner. */
export const ProposeAdministrationConfigurationRequestSchema = z.discriminatedUnion(
  'targetFamily',
  [
    CatalogConfigurationProposalSchema,
    WorkerGitReadConfigurationProposalSchema,
    PolicyConfigurationProposalSchema,
  ]
);

const CandidateFields = {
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

/**
 * The context presets that are active while nobody has written a Policy, in their one order. Stored
 * candidates name them, so a name is never used again with another meaning.
 */
export const SHIPPED_CONTEXT_PRESETS = [
  'owner-direct',
  'workspace-members',
  'agent-initiated',
] as const;
const ShippedContextPresetSchema = z.enum(SHIPPED_CONTEXT_PRESETS);
export type ShippedContextPreset = z.infer<typeof ShippedContextPresetSchema>;

/**
 * Which shipped presets the first Policy keeps, and which end with it. Core names every preset of its
 * day, and the application checks that. This schema also reads older candidates, which may name fewer.
 */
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

const ProviderConfigurationCandidateArtifactSchema = z
  .object({
    targetFamily: z.literal('provider'),
    targetId: z.string().min(1),
    expectedRevision: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    changes: z.record(z.string(), z.unknown()),
    ...CandidateFields,
  })
  .strict();

const GatewayModelPresetsCandidateArtifactSchema = z
  .object({
    targetFamily: z.literal('gateway'),
    targetId: z.literal('model-presets'),
    fileId: z.literal('model-presets.jsonc'),
    expectedRevision: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    changes: z.record(z.string(), z.unknown()),
    ...CandidateFields,
  })
  .strict();

const GatewayRoutingCandidateArtifactSchema = z
  .object({
    targetFamily: z.literal('gateway'),
    targetId: z
      .string()
      .min(1)
      .refine((id) => id !== 'model-presets', {
        message: 'Gateway model-presets candidates require fileId "model-presets.jsonc".',
      }),
    expectedRevision: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    changes: z.record(z.string(), z.unknown()),
    ...CandidateFields,
  })
  .strict();

/** Immutable private candidate with server-derived retained failure evidence for Worker repairs. */
export const ConfigurationCandidateArtifactSchema = z.union([
  PolicyConfigurationProposalSchema.extend({
    ...CandidateFields,
    policyProposal: PolicyWriteProposalV1Schema,
    reviewContextDigest: PolicyDigestV1Schema,
    originalEdit: ValidatedPolicyEditSchema,
    warnings: z.array(PolicyConfigurationWarningSchema).optional(),
    /** Present exactly while the shipped defaults apply. Core writes it, and no proposal can. */
    shippedDefaults: ShippedDefaultsSchema.optional(),
  }).strict(),
  ProviderConfigurationCandidateArtifactSchema,
  GatewayModelPresetsCandidateArtifactSchema,
  GatewayRoutingCandidateArtifactSchema,
  WorkerGitReadConfigurationProposalSchema.extend({
    ...CandidateFields,
    failureEvidence: z
      .object({
        launchId: LaunchIdSchema,
        snapshotId: z.string().min(1),
        snapshotDigest: z.string().regex(/^[0-9a-f]{64}$/),
        repositoryInputId: z.string().min(1),
        explanationDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      })
      .strict(),
  }).strict(),
]);

/** Fixed private Tool input; current invocation and Policy authority are server-derived. */
export const ApplyDelegatedAdministrationConfigurationRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    candidate: ConfigurationCandidateRefSchema,
  })
  .strict();

/** Exact catalog preview; configuration authority remains with the server owner. */
export type ConfigurationCandidateArtifact = z.infer<typeof ConfigurationCandidateArtifactSchema>;

/** Human command confirming the exact immutable candidate shown in the private Thread. */
export const ApplyAdministrationConfigurationRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    candidate: ConfigurationCandidateRefSchema,
    confirmation: z
      .object({
        action: z.literal('administration.configuration.apply'),
        contentDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      })
      .strict(),
  })
  .strict()
  .refine((value) => value.confirmation.contentDigest === value.candidate.contentDigest, {
    message: 'Confirmation must bind the exact candidate digest.',
    path: ['confirmation'],
  });

/** Persisted configuration and actual reload outcome, without claiming provider readiness. */
export const ApplyAdministrationConfigurationResponseSchema = z
  .object({
    candidate: ConfigurationCandidateRefSchema.strip(),
    persisted: z.boolean(),
    revision: z.string().nullable(),
    reload: z.enum(['applied', 'rejected', 'failed', 'not-attempted']),
    restartRequired: z.boolean(),
  })
  .strip();

/** Catalog proposal input validated again by its configuration owner. */
export type ProposeAdministrationConfigurationRequest = z.infer<
  typeof ProposeAdministrationConfigurationRequestSchema
>;
/** Payload-bound human configuration command. */
export type ApplyAdministrationConfigurationRequest = z.infer<
  typeof ApplyAdministrationConfigurationRequestSchema
>;
/** Truthful persistence/reload result of the human command. */
export type ApplyAdministrationConfigurationResponse = z.infer<
  typeof ApplyAdministrationConfigurationResponseSchema
>;
