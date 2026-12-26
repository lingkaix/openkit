import {
  LaunchIdSchema,
  PendingRequestClaimSchema,
  PendingRequestDispositionSchema,
  PendingRequestEndingSchema,
  PendingRequestResolutionSchema,
  PendingRequestStateSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  VaultGrantIdSchema,
  VaultReferenceIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { ApprovalEffectPreviewSchema } from './pending-request.js';
import { addRawSecretIssues } from './raw-secrets.js';
import { CreateWorkspaceVaultGrantRequestSchema } from './vault-admin.js';

/** Exact non-secret bounds admitted by the two current grant issuers. */
export const VaultGrantRequestTermsSchema = CreateWorkspaceVaultGrantRequestSchema.omit({
  injectionPath: true,
})
  .safeExtend({
    referenceId: VaultReferenceIdSchema,
    ownerScope: z.enum(['workspace', 'server']),
    lifetime: z.enum(['workspace', 'server']),
    injectionPath: z.enum([
      'gateway-only',
      'runtime-env',
      'runtime-file',
      'runtime-token',
      'external-handle',
    ]),
    mcpSource: z
      .object({
        serverId: z.string().min(1).max(128),
        slot: z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
      })
      .strict()
      .optional(),
  })
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
    if (value.ownerScope !== value.lifetime)
      ctx.addIssue({ code: 'custom', message: 'Grant lifetime must match its owning scope.' });
    if (value.ownerScope === 'server' && value.injectionPath !== 'gateway-only')
      ctx.addIssue({ code: 'custom', message: 'Server grants require Gateway-only visibility.' });
    if (value.injectionPath !== 'gateway-only' && value.targetCapabilityId !== undefined)
      ctx.addIssue({
        code: 'custom',
        message: 'Worker-visible credential grants cannot target a capability.',
      });
  });

/** Captures exact terms on a selected Thread; trusted Worker assembly supplies its own execution lineage. */
export const RequestVaultGrantSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    requestId: RequestIdSchema,
    terms: VaultGrantRequestTermsSchema,
  })
  .strict();

/** Reads requests on one currently visible Thread. */
export const ListVaultGrantRequestsSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
  })
  .strict();

/** Consumes the named approved intent; callers cannot replace its captured terms. */
export const IssueRequestedVaultGrantSchema = ListVaultGrantRequestsSchema.safeExtend({
  approvalRequestId: z.string().min(1),
}).strict();

/** Workflow projection preserves requested authority separately from the actual issued grant identity. */
export const VaultGrantRequestViewSchema = z
  .object({
    approvalRequestId: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    raisingTurnId: TurnIdSchema,
    responsibleUserId: UserIdSchema,
    requesterKind: z.enum(['person', 'worker']),
    agentId: z.string().nullable(),
    launchId: LaunchIdSchema.nullable(),
    terms: VaultGrantRequestTermsSchema,
    state: PendingRequestStateSchema,
    resolution: PendingRequestResolutionSchema.nullable(),
    ending: PendingRequestEndingSchema.nullable(),
    claim: PendingRequestClaimSchema,
    disposition: PendingRequestDispositionSchema.nullable(),
    delivery: z.enum(['undelivered', 'frozen', 'delivered', 'delivery-unknown', 'closed-out']),
    decidingActorId: UserIdSchema.nullable(),
    grantId: VaultGrantIdSchema.nullable(),
    createdAt: z.string().datetime(),
    handsOutSecretValue: z.boolean(),
    valueDisclosure: z.string().nullable(),
    effect: ApprovalEffectPreviewSchema,
    canApprove: z.boolean(),
    canIssue: z.boolean(),
  })
  .strip()
  .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []));

/** Request inventory contains no credential material or credential authentication context. */
export const ListVaultGrantRequestsResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    items: z.array(VaultGrantRequestViewSchema),
  })
  .strip();

/** Supported exact terms; this type is neither an approval nor a VaultGrant. */
export type VaultGrantRequestTerms = z.infer<typeof VaultGrantRequestTermsSchema>;
/** Current request and decision projection. */
export type VaultGrantRequestView = z.infer<typeof VaultGrantRequestViewSchema>;
