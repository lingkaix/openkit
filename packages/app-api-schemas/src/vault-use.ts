import {
  AuditEventIdSchema,
  CapabilityCallIdSchema,
  LaunchIdSchema,
  VaultGrantIdSchema,
  VaultReferenceIdSchema,
  VaultUseIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { addRawSecretIssues } from './raw-secrets.js';

const VaultUseHolderKindSchema = z.enum(['worker', 'program', 'unknown']);

const VaultUseSharedExtraFields = {
  consumerWorkspaceId: WorkspaceIdSchema.nullable().optional(),
  shareId: z.string().min(1).nullable().optional(),
  field: z.string().min(1).nullable().optional(),
  injectionPath: z.string().min(1).nullable().optional(),
  target: z.string().min(1).nullable().optional(),
  connectionId: z.string().min(1).nullable().optional(),
  holderKind: VaultUseHolderKindSchema.nullable().optional(),
  holderId: z.string().min(1).nullable().optional(),
  deliveredAt: z.string().datetime().nullable().optional(),
  deliveryProof: z.record(z.string(), z.unknown()).nullable().optional(),
  valueExpiresAt: z.string().datetime().nullable().optional(),
  holderEndedAt: z.string().datetime().nullable().optional(),
  holderEndProof: z.string().min(1).nullable().optional(),
};

/** Redacted workspace vault use record exposed through the App API. */
export const WorkspaceVaultUseRecordSchema = z
  .object({
    useId: VaultUseIdSchema,
    ownerScope: z.literal('workspace'),
    workspaceId: WorkspaceIdSchema,
    vaultReferenceId: VaultReferenceIdSchema,
    materialVersion: z.number().int().positive().nullable(),
    resolvingPath: z.enum(['grant', 'plan', 'admin', 'provider', 'person']),
    grantId: VaultGrantIdSchema.nullable(),
    planId: z.string().min(1).nullable(),
    receiptId: z.string().min(1).nullable(),
    launchId: LaunchIdSchema.nullable(),
    capabilityCallId: CapabilityCallIdSchema.nullable(),
    outcome: z.enum(['succeeded', 'failed', 'denied']),
    failureCode: z.string().min(1).nullable(),
    auditEventId: AuditEventIdSchema.nullable(),
    usedAt: z.string().datetime(),
    ...VaultUseSharedExtraFields,
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Redacted server vault use record exposed through the App API. */
export const ServerVaultUseRecordSchema = z
  .object({
    useId: VaultUseIdSchema,
    ownerScope: z.literal('server'),
    workspaceId: z.null(),
    vaultReferenceId: VaultReferenceIdSchema,
    materialVersion: z.number().int().positive().nullable(),
    resolvingPath: z.enum(['grant', 'plan', 'admin', 'provider', 'person']),
    grantId: VaultGrantIdSchema.nullable(),
    planId: z.string().min(1).nullable(),
    receiptId: z.string().min(1).nullable(),
    launchId: LaunchIdSchema.nullable(),
    capabilityCallId: CapabilityCallIdSchema.nullable(),
    outcome: z.enum(['succeeded', 'failed', 'denied']),
    failureCode: z.string().min(1).nullable(),
    auditEventId: AuditEventIdSchema.nullable(),
    usedAt: z.string().datetime(),
    ...VaultUseSharedExtraFields,
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Redacted workspace vault use record list response. */
export const ListWorkspaceVaultUseRecordsResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    vaultUseRecords: z.array(WorkspaceVaultUseRecordSchema),
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Redacted server vault use record list response. */
export const ListServerVaultUseRecordsResponseSchema = z
  .object({
    vaultUseRecords: z.array(ServerVaultUseRecordSchema),
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Redacted workspace vault use record. */
export type WorkspaceVaultUseRecord = z.infer<typeof WorkspaceVaultUseRecordSchema>;
/** Redacted server vault use record. */
export type ServerVaultUseRecord = z.infer<typeof ServerVaultUseRecordSchema>;
/** Redacted workspace vault use record list response. */
export type ListWorkspaceVaultUseRecordsResponse = z.infer<
  typeof ListWorkspaceVaultUseRecordsResponseSchema
>;
/** Redacted server vault use record list response. */
export type ListServerVaultUseRecordsResponse = z.infer<
  typeof ListServerVaultUseRecordsResponseSchema
>;
