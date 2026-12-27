import { WorkerCredentialProtectionSchema } from '@openkit/config-schema/worker-credentials';
import {
  AgentIdSchema,
  LaunchIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  VaultGrantIdSchema,
  VaultReferenceIdSchema,
  VaultUseIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  handsOutSecretValue,
  InjectionVisibilitySchema,
  WorkspaceBackupIdSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { addRawSecretIssues } from './raw-secrets.js';
import { WorkspaceVaultGrantSchema } from './vault-injection.js';

export { handsOutSecretValue };

/** Single disclosure shown whenever a grant or grant request uses a path that hands out the value. */
export const GRANT_VALUE_HANDOUT_DISCLOSURE =
  'The Worker gets the value itself. If you withdraw the grant later, a Worker that already has the value keeps it until it ends, and a copy outside OpenKit keeps working.';

/** Returns the single grant disclosure sentence when any delivery path hands out the value, else null. */
export function grantValueDisclosure(paths: readonly string[]): string | null {
  return paths.some(handsOutSecretValue) ? GRANT_VALUE_HANDOUT_DISCLOSURE : null;
}

/** Provider revocation page URL for known secret kinds, or null when no fixed provider page is known. */
export function providerRevocationUrlForSecretKind(secretKind: string): string | null {
  if (secretKind === 'github-token') return 'https://github.com/settings/tokens';
  return null;
}

/** Vault admin backend health states exposed through the App API. */
export const VaultAdminHealthStateSchema = z.enum(['available', 'locked', 'unavailable']);

/** Redacted vault admin status response payload. */
export const VaultAdminStatusResponseSchema = z
  .object({
    state: VaultAdminHealthStateSchema,
    diagnostic: z.string().min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Vault admin unlock request payload. */
export const VaultAdminUnlockRequestSchema = z.object({}).strict();

/** Request-only Codex material for the actual human's harness Login. */
export const VaultAdminBootstrapCodexAuthJsonRequestSchema = z
  .object({ authJsonBase64: z.string().min(1) })
  .strict();

/** Deployment-admin provider API-key input. */
export const SetProviderApiKeyRequestSchema = z
  .object({
    expectedSecretRef: z.string().min(1).nullable(),
    apiKey: z.string().min(1).max(65_536),
  })
  .strict();

/** Provider profile id that is safe for file, Vault-reference, and redacted response use. */
export const ProviderApiKeyProfileIdSchema = z
  .string()
  .min(1)
  .max(119)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/)
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Redacted provider API-key configuration result. */
export const SetProviderApiKeyResponseSchema = z
  .object({
    configured: z.literal(true),
    providerId: ProviderApiKeyProfileIdSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Vault admin workspace reference rebind request payload. */
export const VaultAdminRebindWorkspaceReferenceRequestSchema = z
  .object({
    materialBase64: z.string().min(1),
  })
  .strict();

/** Vault admin workspace reference rebind response payload. */
export const VaultAdminRebindWorkspaceReferenceResponseSchema = z
  .object({
    currentVersion: z.number().int().positive(),
    ownerScope: z.literal('workspace'),
    referenceId: VaultReferenceIdSchema,
    secretKind: z.string().min(1),
    status: z.literal('active'),
    workspaceId: WorkspaceIdSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Maximum byte size for a Vault secret create or replace HTTP request body (512 KiB). */
export const VAULT_SECRET_REQUEST_MAX_BYTES = 512 * 1024;
/** Maximum number of declared fields in one Vault item. */
export const VAULT_MAX_FIELDS = 32;
/** Maximum combined input length across all fields of one Vault item. */
export const VAULT_COMBINED_INPUT_MAX_CHARS = 65_536;

/** Closed field identifier format for Vault item fields. */
export const VaultFieldIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_-]*$/)
  .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []));

/** Supported field types accepted when creating a Vault item. */
export const VaultFieldTypeSchema = z.enum([
  'text',
  'concealed',
  'url',
  'totp',
  'private-key',
  'file',
  'json',
]);

/** Non-secret field declaration exposed on Vault item metadata (preserves future unknown types). */
export const VaultFieldDeclarationSchema = z
  .object({
    id: z.string().min(1).max(128),
    type: z.string().min(1).max(64),
  })
  .strict()
  .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []));

/** One request-only field value supplied when creating or replacing a Vault item. */
export const AuthoredVaultFieldInputSchema = z.union([
  z
    .object({
      id: VaultFieldIdSchema,
      type: VaultFieldTypeSchema.exclude(['file']).optional(),
      value: z.string().min(1).max(VAULT_COMBINED_INPUT_MAX_CHARS),
    })
    .strict(),
  z
    .object({
      id: VaultFieldIdSchema,
      type: VaultFieldTypeSchema.optional(),
      base64: z.string().min(1).max(131_072),
    })
    .strict(),
]);

/** Authored array of fields for a new or replaced Vault item with unique ids and combined input limit. */
export const AuthoredVaultFieldsInputSchema = z
  .array(AuthoredVaultFieldInputSchema)
  .min(1)
  .max(VAULT_MAX_FIELDS)
  .superRefine((fields, ctx) => {
    const seen = new Set<string>();
    let total = 0;
    for (let i = 0; i < fields.length; i++) {
      const entry = fields[i]!;
      if (seen.has(entry.id)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'id'],
          message: `Duplicate Vault field id "${entry.id}".`,
        });
      }
      seen.add(entry.id);
      if ('value' in entry) {
        total += entry.value.length;
      } else {
        const cleaned = entry.base64.trim();
        if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
          ctx.addIssue({
            code: 'custom',
            path: [i, 'base64'],
            message: 'Field base64 payload must be valid canonical base64.',
          });
        } else {
          const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
          total += Math.floor((cleaned.length * 3) / 4) - padding;
        }
      }
    }
    if (total > VAULT_COMBINED_INPUT_MAX_CHARS) {
      ctx.addIssue({
        code: 'custom',
        message: `Combined Vault field input exceeds the ${VAULT_COMBINED_INPUT_MAX_CHARS}-character limit.`,
      });
    }
  });

/** Vault destination string input (HTTP(S) origin or host:port). */
export const VaultDestinationInputSchema = z
  .string()
  .min(1)
  .max(2048)
  .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []));

/** Redacted workspace vault reference payload. */
export const VaultAdminWorkspaceReferenceSchema = z
  .object({
    currentVersion: z.number().int().nonnegative(),
    ownerScope: z.literal('workspace'),
    referenceId: VaultReferenceIdSchema,
    secretKind: z.string().min(1),
    status: z.enum(['active', 'revoked', 'unbound']),
    workspaceId: WorkspaceIdSchema,
    displayName: z.string().min(1).optional(),
    fields: z.array(VaultFieldDeclarationSchema).min(1).optional(),
    workersMayHold: z.boolean().optional(),
    peopleMaySee: z.boolean().optional(),
    destinations: z.array(z.string().min(1)).nullable().optional(),
    expiresAt: z.string().datetime().nullable().optional(),
    endedAt: z.string().datetime().nullable().optional(),
    endedReason: z.string().min(1).nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** One Turn whose Worker holds or uses a credential. */
export const CredentialHolderTurnSchema = z
  .object({ threadId: ThreadIdSchema, turnId: TurnIdSchema })
  .strict();

/** One Core connection program holding a credential value. */
export const CredentialHolderProgramSchema = z
  .object({
    connectionId: z.string().min(1),
    sessionId: z.string().min(1).nullable(),
  })
  .strict()
  .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []));

/**
 * Uniform holder list used across withdrawal preview, ordinary withdrawal, and emergency withdrawal.
 * `turns` names holders whose Thread the caller may read; `hiddenCount` counts holders whose Thread
 * the caller may not read; `programs` names open connection programs holding the value when present;
 * `complete` is false whenever a use or Sandbox record could not be read.
 */
export const CredentialHoldersSchema = z
  .object({
    turns: z.array(CredentialHolderTurnSchema),
    hiddenCount: z.number().int().nonnegative(),
    complete: z.boolean(),
    programs: z.array(CredentialHolderProgramSchema).optional(),
  })
  .strict();

/** A shown value can outlive every Worker and program. A person cannot be stopped. */
export const VaultValueExposureSchema = CredentialHoldersSchema.extend({
  shownToPerson: z.literal(true).optional(),
});

/** What an ordinary withdrawal cannot take back. The withdrawal itself is complete. */
const KeptCredentialSchema = {
  keptByTurns: CredentialHoldersSchema.describe(
    'The Turns whose Worker already has or may have the credential value. The Worker keeps it until its Sandbox stops. OpenKit stops no Worker for an ordinary withdrawal.'
  ),
};

const retainedCopies = {
  backups: z
    .array(
      z.strictObject({
        backupId: WorkspaceBackupIdSchema,
        createdAt: z.iso.datetime(),
        kind: z.enum(['backup', 'preservation', 'asFound']),
      })
    )
    .describe('Earlier copies that may still hold the encrypted value.'),
  backupInventoryComplete: z.boolean(),
};

/** A revoked Workspace secret, whether its stored material was erased, and who keeps it for a while. */
export const RevokeWorkspaceVaultSecretResponseSchema =
  VaultAdminWorkspaceReferenceSchema.safeExtend({
    ...retainedCopies,
    storedValueErased: z.boolean(),
    providerRevocationUrl: z.string().nullable(),
    keptByTurns: VaultValueExposureSchema,
  });

/** A revoked Workspace grant, and who keeps its credential for a while. */
export const RevokeWorkspaceVaultGrantResponseSchema =
  WorkspaceVaultGrantSchema.safeExtend(KeptCredentialSchema);

/** Emergency revocation of a Workspace secret: stops holders and reports who was stopped and who may still have the value. */
export const EmergencyRevokeWorkspaceVaultSecretResponseSchema =
  VaultAdminWorkspaceReferenceSchema.safeExtend({
    ...retainedCopies,
    storedValueErased: z.boolean(),
    stoppedTurns: CredentialHoldersSchema,
    stillMayHave: VaultValueExposureSchema,
    providerRevocationUrl: z.string().nullable(),
  });

/** Proof that a Worker got one version of a secret in its file, keyed by the Vault use id. */
export const VaultBindingDeliveryProofSchema = z
  .object({
    declarationId: z.string().min(1).max(4096),
    useId: VaultUseIdSchema,
    materialVersion: z.number().int().positive().safe(),
    access: z.literal('read-only'),
    realizedProtection: WorkerCredentialProtectionSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Revocation of one Worker's credential binding: stops that Worker and reports whether the stop is proved. */
export const RevokeVaultBindingResponseSchema = z
  .object({
    useId: VaultUseIdSchema,
    state: z.enum(['removed', 'stopping']),
    fenceRef: z.string().min(1).nullable(),
    stoppedTurns: CredentialHoldersSchema,
    stillMayHave: CredentialHoldersSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Request payload to preview the impact of withdrawing a Workspace secret or grant. */
export const WithdrawalPreviewRequestSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    referenceId: VaultReferenceIdSchema.optional(),
    grantId: VaultGrantIdSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasRef = value.referenceId !== undefined;
    const hasGrant = value.grantId !== undefined;
    if (hasRef === hasGrant) {
      ctx.addIssue({
        code: 'custom',
        message: 'Specify exactly one of referenceId or grantId.',
      });
    }
  });

/** One Workspace Agent or MCP tool server whose configured binding depends on the credential. */
export const WithdrawalAffectedBindingSchema = z
  .object({
    kind: z.enum(['agent', 'mcp-server']),
    id: z.string().min(1),
    name: z.string().min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Impact on uncollected Worker files if a secret or grant is withdrawn. */
export const WithdrawalFilesImpactSchema = z
  .object({
    scope: z.enum(['secret', 'grant']),
    closureDuration: z.enum(['permanent', 'until-new-grant']),
    hasUncollectedOrActiveValueHolders: z.boolean(),
    summary: z.string().min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Read-only impact preview for withdrawing a Workspace secret or grant. */
export const WithdrawalPreviewResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    targetKind: z.enum(['secret', 'grant']),
    referenceId: VaultReferenceIdSchema,
    grantId: VaultGrantIdSchema.nullable(),
    secretKind: z.string().min(1),
    status: z.enum(['active', 'revoked', 'unbound', 'expired']),
    workersWithValue: VaultValueExposureSchema,
    workersUsingThroughOpenKit: CredentialHoldersSchema,
    affectedAgentsAndTools: z.array(WithdrawalAffectedBindingSchema),
    filesImpact: WithdrawalFilesImpactSchema,
    providerRevocationUrl: z.string().nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Redacted workspace vault reference list response payload. */
export const VaultAdminListWorkspaceReferencesResponseSchema = z
  .object({
    items: z.array(VaultAdminWorkspaceReferenceSchema),
    workspaceId: WorkspaceIdSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Vault admin lock response payload. */
export const VaultAdminLockResponseSchema = VaultAdminStatusResponseSchema;

/** Vault admin unlock response payload. */
export const VaultAdminUnlockResponseSchema = VaultAdminStatusResponseSchema;

/** Vault admin health state. */
export type VaultAdminHealthState = z.infer<typeof VaultAdminHealthStateSchema>;
/** Redacted vault admin status response. */
export type VaultAdminStatusResponse = z.infer<typeof VaultAdminStatusResponseSchema>;
/** Vault admin unlock request. */
export type VaultAdminUnlockRequest = z.infer<typeof VaultAdminUnlockRequestSchema>;
/** Vault admin Codex auth JSON bootstrap request. */
export type VaultAdminBootstrapCodexAuthJsonRequest = z.infer<
  typeof VaultAdminBootstrapCodexAuthJsonRequestSchema
>;
/** Vault admin Codex auth JSON bootstrap response. */
export type VaultAdminBootstrapCodexAuthJsonResponse = z.infer<
  typeof VaultAdminBootstrapCodexAuthJsonResponseSchema
>;
/** Deployment-admin provider API-key input. */
export type SetProviderApiKeyRequest = z.infer<typeof SetProviderApiKeyRequestSchema>;
/** Redacted provider API-key configuration result. */
export type SetProviderApiKeyResponse = z.infer<typeof SetProviderApiKeyResponseSchema>;
/** Vault admin workspace reference rebind request. */
export type VaultAdminRebindWorkspaceReferenceRequest = z.infer<
  typeof VaultAdminRebindWorkspaceReferenceRequestSchema
>;
/** Vault admin workspace reference rebind response. */
export type VaultAdminRebindWorkspaceReferenceResponse = z.infer<
  typeof VaultAdminRebindWorkspaceReferenceResponseSchema
>;
/** One Turn holding or using a credential. */
export type CredentialHolderTurn = z.infer<typeof CredentialHolderTurnSchema>;
/** One Core connection program holding a credential. */
export type CredentialHolderProgram = z.infer<typeof CredentialHolderProgramSchema>;
/** Uniform holder list projection. */
export type VaultValueExposure = z.infer<typeof VaultValueExposureSchema>;
export type CredentialHolders = z.infer<typeof CredentialHoldersSchema>;
/** Revoked Workspace secret with erasure fact and Turns that keep it. */
export type RevokeWorkspaceVaultSecretResponse = z.infer<
  typeof RevokeWorkspaceVaultSecretResponseSchema
>;
/** Revoked Workspace grant with the Turns that keep its credential. */
export type RevokeWorkspaceVaultGrantResponse = z.infer<
  typeof RevokeWorkspaceVaultGrantResponseSchema
>;
/** Emergency revocation result for a Workspace secret. */
export type EmergencyRevokeWorkspaceVaultSecretResponse = z.infer<
  typeof EmergencyRevokeWorkspaceVaultSecretResponseSchema
>;
/** Proof that a Worker got one version of a secret in its file. */
export type VaultBindingDeliveryProof = z.infer<typeof VaultBindingDeliveryProofSchema>;
/** Revocation result for one Worker credential binding. */
export type RevokeVaultBindingResponse = z.infer<typeof RevokeVaultBindingResponseSchema>;
/** Preview request for withdrawing a Workspace secret or grant. */
export type WithdrawalPreviewRequest = z.infer<typeof WithdrawalPreviewRequestSchema>;
/** Affected Agent or MCP tool server in a withdrawal preview. */
export type WithdrawalAffectedBinding = z.infer<typeof WithdrawalAffectedBindingSchema>;
/** Files impact summary in a withdrawal preview. */
export type WithdrawalFilesImpact = z.infer<typeof WithdrawalFilesImpactSchema>;
/** Withdrawal impact preview response. */
export type WithdrawalPreviewResponse = z.infer<typeof WithdrawalPreviewResponseSchema>;
/** Redacted workspace vault reference. */
export type VaultAdminWorkspaceReference = z.infer<typeof VaultAdminWorkspaceReferenceSchema>;
/** Redacted workspace vault reference list response. */
export type VaultAdminListWorkspaceReferencesResponse = z.infer<
  typeof VaultAdminListWorkspaceReferencesResponseSchema
>;
/** Vault admin lock response. */
export type VaultAdminLockResponse = z.infer<typeof VaultAdminLockResponseSchema>;
/** Vault admin unlock response. */
export type VaultAdminUnlockResponse = z.infer<typeof VaultAdminUnlockResponseSchema>;

/** Optional limits shared by secret create, replace, and narrow-only edit inputs. */
export const VaultSecretLimitsInputShape = {
  displayName: z
    .string()
    .min(1)
    .max(256)
    .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []))
    .optional(),
  workersMayHold: z.boolean().optional(),
  peopleMaySee: z.boolean().optional(),
  destinations: z.array(VaultDestinationInputSchema).max(64).nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
};

/** Validates that a secret create/replace request provides either single `material` or structured `fields`. */
export function refineSecretMaterialOrFields(
  value: {
    readonly material?: string | undefined;
    readonly fields?: readonly unknown[] | undefined;
  },
  ctx: z.RefinementCtx
): void {
  const hasMaterial = value.material !== undefined;
  const hasFields = value.fields !== undefined;
  if (hasMaterial === hasFields) {
    ctx.addIssue({
      code: 'custom',
      message: 'Provide exactly one of material or fields.',
    });
  }
}

/** Shape for creating a Workspace Vault secret with either single material or structured fields. */
export const CreateWorkspaceVaultSecretRequestShape = {
  secretKind: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/)
    .superRefine((value, ctx) => addRawSecretIssues(value, ctx, [])),
  material: z.string().min(1).max(VAULT_COMBINED_INPUT_MAX_CHARS).optional(),
  fields: AuthoredVaultFieldsInputSchema.optional(),
  ...VaultSecretLimitsInputShape,
};

/** Request-only secret material for a new workspace reference. */
export const CreateWorkspaceVaultSecretRequestSchema = z
  .object(CreateWorkspaceVaultSecretRequestShape)
  .strict()
  .superRefine(refineSecretMaterialOrFields);

/** Shape for replacing all field values (and optionally updating limits) of an active secret. */
export const RotateWorkspaceVaultSecretRequestShape = {
  material: z.string().min(1).max(VAULT_COMBINED_INPUT_MAX_CHARS).optional(),
  fields: AuthoredVaultFieldsInputSchema.optional(),
  workersMayHold: z.boolean().optional(),
  peopleMaySee: z.boolean().optional(),
  destinations: z.array(VaultDestinationInputSchema).max(64).nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
};

/** Request-only replacement material; reference identity and ownership are immutable. */
export const RotateWorkspaceVaultSecretRequestSchema = z
  .object(RotateWorkspaceVaultSecretRequestShape)
  .strict()
  .superRefine(refineSecretMaterialOrFields);

/** Narrow-only edit of an active Workspace Vault item without entering new secret values. */
export const EditWorkspaceVaultSecretRequestShape = {
  ...VaultSecretLimitsInputShape,
};

export const EditWorkspaceVaultSecretRequestSchema = z
  .object(EditWorkspaceVaultSecretRequestShape)
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.displayName === undefined &&
      value.workersMayHold === undefined &&
      value.peopleMaySee === undefined &&
      value.destinations === undefined &&
      value.expiresAt === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Specify at least one property to update.',
      });
    }
  });

/** Exact restrictions supported by current Gateway and Worker credential consumers. */
const WorkspaceVaultGrantTargets = {
  targetAgentId: AgentIdSchema.superRefine((value, ctx) =>
    addRawSecretIssues(value, ctx, [])
  ).optional(),
  targetLaunchId: LaunchIdSchema.superRefine((value, ctx) =>
    addRawSecretIssues(value, ctx, [])
  ).optional(),
  targetCapabilityId: z.enum(['mcp.list-tools', 'mcp.call-tool']).optional(),
};

/** Create a Workspace-lifetime grant for a supported sink with optional exact restrictions. */
export const CreateWorkspaceVaultGrantRequestSchema = z
  .object({
    referenceId: VaultReferenceIdSchema,
    expiresAt: z.string().datetime().optional(),
    injectionPath: z.enum(['gateway-only', 'runtime-env', 'runtime-file']).optional(),
    shareId: z.string().min(1).optional(),
    field: VaultFieldIdSchema.optional(),
    destination: VaultDestinationInputSchema.optional(),
    ...WorkspaceVaultGrantTargets,
  })
  .strict();

/** Replace an existing Workspace grant with strictly reduced authority. */
export const NarrowWorkspaceVaultGrantRequestSchema = z
  .object({
    constraints: z
      .object({
        ...WorkspaceVaultGrantTargets,
        expiresAt: z.string().datetime().optional(),
        allowedInjectionPaths: z.array(InjectionVisibilitySchema).min(1).optional(),
      })
      .strict(),
  })
  .strict();

/** Redacted original and replacement grants; bindings require a separate explicit update. */
export const NarrowWorkspaceVaultGrantResponseSchema = z
  .object({
    revokedGrant: WorkspaceVaultGrantSchema,
    grant: WorkspaceVaultGrantSchema,
    ...KeptCredentialSchema,
  })
  .strict();

/** Workspace secret creation input. */
export type CreateWorkspaceVaultSecretRequest = z.infer<
  typeof CreateWorkspaceVaultSecretRequestSchema
>;
/** Workspace secret rotation input. */
export type RotateWorkspaceVaultSecretRequest = z.infer<
  typeof RotateWorkspaceVaultSecretRequestSchema
>;
/** Workspace secret edit input (narrowing only). */
export type EditWorkspaceVaultSecretRequest = z.infer<typeof EditWorkspaceVaultSecretRequestSchema>;
/** Workspace grant input with optional exact target restrictions. */
export type CreateWorkspaceVaultGrantRequest = z.infer<
  typeof CreateWorkspaceVaultGrantRequestSchema
>;

/** Redacted personal harness Login metadata; null observations mean unknown. */
export const VaultLoginViewSchema = z
  .object({
    referenceId: VaultReferenceIdSchema,
    provider: z.literal('codex'),
    status: z.enum(['active', 'revoked', 'unbound']),
    currentVersion: z.number().int().nonnegative(),
    quarantined: z.boolean(),
    observations: z.null(),
  })
  .strict();
/** The actual caller's own explicit Logins, without upstream account identity. */
export const ListVaultLoginsResponseSchema = z
  .object({ items: z.array(VaultLoginViewSchema) })
  .strict();
/** Address one existing Login; neither caller authority nor lifecycle metadata is authored here. */
export const VaultLoginReferenceRequestSchema = z
  .object({ referenceId: VaultReferenceIdSchema })
  .strict();
/** Public reference-only Login projection. */
export type VaultLoginView = z.infer<typeof VaultLoginViewSchema>;

/** Quarantined personal harness Login with emergency holder containment status. */
export const QuarantineVaultLoginResponseSchema = VaultLoginViewSchema.safeExtend({
  stoppedTurns: CredentialHoldersSchema,
  stillMayHave: CredentialHoldersSchema,
});
/** Public quarantined Login response. */
export type QuarantineVaultLoginResponse = z.infer<typeof QuarantineVaultLoginResponseSchema>;

/** Existing redacted User Login result; never a material or grant projection. */
export const VaultAdminBootstrapCodexAuthJsonResponseSchema = VaultLoginViewSchema;
