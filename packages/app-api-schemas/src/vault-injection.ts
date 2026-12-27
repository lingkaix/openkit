import {
  LaunchIdSchema,
  PermissionDecisionIdSchema,
  VaultGrantIdSchema,
  VaultReferenceIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { addRawSecretIssues } from './raw-secrets.js';

/** Non-secret workspace vault grant metadata exposed through the App API. */
export const WorkspaceVaultGrantSchema = z
  .object({
    issuance: z.enum(['target', 'imported-history']),
    grantId: VaultGrantIdSchema,
    vaultReferenceId: VaultReferenceIdSchema,
    ownerScope: z.literal('workspace'),
    workspaceId: WorkspaceIdSchema,
    userId: z.null(),
    subjectSummary: z.string().min(1).nullable(),
    targetAgentId: z.string().min(1).nullable(),
    targetLaunchId: LaunchIdSchema.nullable(),
    targetCapabilityId: z.string().min(1).nullable(),
    allowedInjectionPaths: z.array(z.string().min(1)),
    // Projects retained VaultGrantLifetime. Stored rows keep these values unchanged.
    lifetime: z.enum(['capability-call', 'turn', 'launch', 'workspace', 'server']),
    policyDecisionId: PermissionDecisionIdSchema.nullable(),
    approvalId: z.string().min(1).nullable(),
    status: z.enum(['active', 'revoked', 'expired']),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime().nullable(),
    shareId: z.string().min(1).nullable().optional(),
    field: z.string().min(1).nullable().optional(),
    destination: z.string().min(1).nullable().optional(),
    connectionId: z.string().min(1).nullable().optional(),
    endedAt: z.string().datetime().nullable().optional(),
    endedReason: z.string().min(1).nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []));

/** Listed Workspace vault grant with derived delivery-class disclosure. */
export const ListedWorkspaceVaultGrantSchema = WorkspaceVaultGrantSchema.safeExtend({
  handsOutSecretValue: z.boolean(),
  valueDisclosure: z.string().nullable(),
});

/** Workspace vault grant list response. */
export const ListWorkspaceVaultGrantsResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    items: z.array(ListedWorkspaceVaultGrantSchema),
  })
  .strict()
  .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []));

/** Non-secret workspace vault grant metadata. */
export type WorkspaceVaultGrant = z.infer<typeof WorkspaceVaultGrantSchema>;
/** Listed workspace vault grant metadata with derived delivery disclosure. */
export type ListedWorkspaceVaultGrant = z.infer<typeof ListedWorkspaceVaultGrantSchema>;
/** Workspace vault grant list response. */
export type ListWorkspaceVaultGrantsResponse = z.infer<
  typeof ListWorkspaceVaultGrantsResponseSchema
>;
