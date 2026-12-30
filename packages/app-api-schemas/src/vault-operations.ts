import { ActionMcpGrantTargetSchema } from '@openkit/config-schema/mcp-credentials';
import {
  UserIdSchema,
  VaultGrantIdSchema,
  VaultReferenceIdSchema,
  VaultUseIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';
import { addRawSecretIssues } from './raw-secrets.js';
import {
  CreateWorkspaceVaultGrantRequestSchema,
  CreateWorkspaceVaultSecretRequestSchema,
  CreateWorkspaceVaultSecretRequestShape,
  CredentialHoldersSchema,
  EditWorkspaceVaultSecretRequestSchema,
  EditWorkspaceVaultSecretRequestShape,
  EmergencyRevokeWorkspaceVaultSecretResponseSchema,
  ListVaultLoginsResponseSchema,
  NarrowWorkspaceVaultGrantRequestSchema,
  NarrowWorkspaceVaultGrantResponseSchema,
  QuarantineVaultLoginResponseSchema,
  RevokeVaultBindingResponseSchema,
  RevokeWorkspaceVaultGrantResponseSchema,
  RevokeWorkspaceVaultSecretResponseSchema,
  RotateWorkspaceVaultSecretRequestSchema,
  RotateWorkspaceVaultSecretRequestShape,
  refineSecretMaterialOrFields,
  SetProviderApiKeyRequestSchema,
  SetProviderApiKeyResponseSchema,
  VaultAdminBootstrapCodexAuthJsonRequestSchema,
  VaultAdminBootstrapCodexAuthJsonResponseSchema,
  VaultAdminListWorkspaceReferencesResponseSchema,
  VaultAdminLockResponseSchema,
  VaultAdminRebindWorkspaceReferenceRequestSchema,
  VaultAdminRebindWorkspaceReferenceResponseSchema,
  VaultAdminStatusResponseSchema,
  VaultAdminUnlockRequestSchema,
  VaultAdminUnlockResponseSchema,
  VaultAdminWorkspaceReferenceSchema,
  VaultBindingDeliveryProofSchema,
  VaultFieldTypeSchema,
  VaultLoginReferenceRequestSchema,
  VaultLoginViewSchema,
  VaultValueExposureSchema,
  WithdrawalPreviewRequestSchema,
  WithdrawalPreviewResponseSchema,
} from './vault-admin.js';
import {
  IssueRequestedVaultGrantSchema,
  ListVaultGrantRequestsResponseSchema,
  ListVaultGrantRequestsSchema,
  RequestVaultGrantSchema,
  VaultGrantRequestViewSchema,
} from './vault-grant-requests.js';
import {
  ListWorkspaceVaultGrantsResponseSchema,
  WorkspaceVaultGrantSchema,
} from './vault-injection.js';
import {
  ListServerVaultUseRecordsResponseSchema,
  ListWorkspaceVaultUseRecordsResponseSchema,
  WorkspaceVaultUseRecordSchema,
} from './vault-use.js';

/** One fixed-User human metadata projection; operation definitions retain read/write posture. */
const personalLoginContract = {
  returnsOneTimeSecret: false,
  successStatus: 200,
  credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
  target: { kind: 'user' },
} as const;

const restoreContract = {
  stability: 'release-coupled',
  returnsOneTimeSecret: false,
  successStatus: 200,
  credentials: ['local-user', 'user-session', 'deployment-administrator'],
  target: { kind: 'server' },
} as const;
const restoreId = z.uuid();
const placeId = z.string().regex(/^[a-f0-9]{64}$/);
const subscription = z.strictObject({
  subscriptionProviderId: z.string(),
  accountSlotId: z.string(),
});

const personalVault = {
  ...personalLoginContract,
  stability: 'release-coupled',
} as const;
const userTarget = z.strictObject({ targetUserId: UserIdSchema.optional() });
const userItem = userTarget.extend({ referenceId: VaultReferenceIdSchema });
const workspaceBackupFields = { backups: true, backupInventoryComplete: true } as const;
const personalReference = z
  .strictObject({
    ...VaultAdminWorkspaceReferenceSchema.shape,
    ownerScope: z.literal('user'),
    workspaceId: z.null(),
    userId: UserIdSchema,
  })
  .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []));
const personalUse = z
  .strictObject({
    ...WorkspaceVaultUseRecordSchema.shape,
    ownerScope: z.literal('user'),
    workspaceId: z.null(),
  })
  .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []));
const showItem = {
  stability: 'release-coupled',
  successStatus: 200,
  returnsOneTimeSecret: true,
  description:
    'Show this item once in your own signed-in session. Once shown, the value cannot be taken back.',
  credentials: ['local-user', 'user-session'],
  outputSchema: z.strictObject({
    fields: z
      .array(
        z.union([
          z.strictObject({
            id: z.string(),
            type: VaultFieldTypeSchema.exclude(['file']),
            value: z.string(),
          }),
          z.strictObject({ id: z.string(), type: VaultFieldTypeSchema, base64: z.string() }),
        ])
      )
      .min(1),
  }),
} as const;
const shareAudience = z.enum(['own-work', 'workspace']);
const share = z
  .strictObject({
    shareId: z.string().min(1),
    referenceId: VaultReferenceIdSchema,
    userId: UserIdSchema,
    workspaceId: WorkspaceIdSchema,
    audience: shareAudience,
    workersMayHold: z.boolean(),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime().nullable(),
    endedAt: z.string().datetime().nullable(),
    endedReason: z.string().nullable(),
    status: z.enum(['active', 'ended', 'workspace-deleted', 'unavailable']),
  })
  .superRefine((value, ctx) => addRawSecretIssues(value, ctx, []));
const shares = z.strictObject({ items: z.array(share) });

export const VAULT_OPERATION_DEFINITIONS = {
  'vault.login-list': {
    stability: 'release-coupled',
    ...personalLoginContract,
    description:
      'Inspect your own explicit harness subscription Logins; observations remain unknown until acquired.',
    inputSchema: z.object({}).strict(),
    outputSchema: ListVaultLoginsResponseSchema,
  },
  'vault.login-quarantine': {
    stability: 'release-coupled',
    ...personalLoginContract,
    description:
      'Restrict an owned active harness Login without revoking its material or grants, stop holders, and report remaining holders.',
    inputSchema: VaultLoginReferenceRequestSchema,
    outputSchema: QuarantineVaultLoginResponseSchema,
  },
  'vault.login-release': {
    stability: 'release-coupled',
    ...personalLoginContract,
    description:
      'Clear Login quarantine only; this does not prove health, repair refresh, grant use or activate it.',
    inputSchema: VaultLoginReferenceRequestSchema,
    outputSchema: VaultLoginViewSchema,
  },
  'vault.binding-deliver': {
    stability: 'release-coupled',
    description:
      'Read the proof that a Worker got one version of a secret in its file. This delivers nothing: OpenKit gives a Worker its secrets when it starts the Worker.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z
      .object({
        workspaceId: WorkspaceIdSchema,
        bindingThreadId: z.string().min(1),
        useId: VaultUseIdSchema,
        materialVersion: z.number().int().positive().safe(),
        requestId: z.uuid(),
      })
      .strict(),
    outputSchema: VaultBindingDeliveryProofSchema,
    credentials: [
      'local-user',
      'user-session',
      'user-bearer',
      'deployment-administrator',
      'worker-package',
      'coordinator',
    ],
    target: { kind: 'addressed-thread', threadField: 'bindingThreadId', missing: 'not-found' },
  },
  'vault.binding-replace': {
    stability: 'release-coupled',
    description:
      'Replace one credential binding with current authorized material; native Login requires exact trusted predecessor correlation.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z
      .object({
        workspaceId: WorkspaceIdSchema,
        bindingThreadId: z.string().min(1),
        useId: VaultUseIdSchema,
        materialVersion: z.number().int().positive().safe(),
        requestId: z.uuid(),
      })
      .strict(),
    outputSchema: VaultBindingDeliveryProofSchema,
    credentials: [
      'local-user',
      'user-session',
      'user-bearer',
      'deployment-administrator',
      'worker-package',
      'coordinator',
    ],
    target: { kind: 'addressed-thread', threadField: 'bindingThreadId', missing: 'not-found' },
  },
  'vault.binding-revoke': {
    stability: 'release-coupled',
    description:
      'Take a secret back from the one Worker that got it at its start. OpenKit records the stop request, stops that Worker, and reports stopped and remaining holders. The grant stays, so the next Worker gets the secret again.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z
      .object({
        workspaceId: WorkspaceIdSchema,
        bindingThreadId: z.string().min(1),
        useId: VaultUseIdSchema,
        requestId: z.uuid(),
      })
      .strict(),
    outputSchema: RevokeVaultBindingResponseSchema,
    credentials: [
      'local-user',
      'user-session',
      'user-bearer',
      'deployment-administrator',
      'worker-package',
      'coordinator',
    ],
    target: { kind: 'addressed-thread', threadField: 'bindingThreadId', missing: 'not-found' },
  },
  'vault.grant-request': {
    stability: 'settled',
    description: 'Request exact supported credential-use authority without issuing a grant.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: RequestVaultGrantSchema,
    outputSchema: VaultGrantRequestViewSchema,
    credentials: [
      'local-user',
      'user-session',
      'user-bearer',
      'deployment-administrator',
      'worker-package',
    ],
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
  },
  'vault.grant-request-list': {
    stability: 'settled',
    description: 'Review supported grant requests on one visible Thread.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: ListVaultGrantRequestsSchema,
    outputSchema: ListVaultGrantRequestsResponseSchema,
    credentials: [
      'local-user',
      'user-session',
      'user-bearer',
      'deployment-administrator',
      'worker-package',
    ],
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
  },
  'vault.grant-issue': {
    stability: 'settled',
    description: 'Issue one grant from an approved exact request after current-authority checks.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: IssueRequestedVaultGrantSchema,
    outputSchema: VaultGrantRequestViewSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
  },
  'vault.restore-status': {
    ...restoreContract,
    description: 'Review the latest whole restore, its provider settings and earlier holders.',
    inputSchema: z.strictObject({}),
    outputSchema: z.strictObject({
      restore: z
        .strictObject({
          restoreId,
          backupId: z.string(),
          backupStartedAt: z.iso.datetime(),
          restoredAt: z.iso.datetime(),
          confirmedAt: z.iso.datetime().nullable(),
          unreadableOwners: z.array(z.strictObject({ owner: z.string(), reason: z.string() })),
          accessNotCompared: z.array(z.string()),
        })
        .nullable(),
      profiles: z.array(
        z.strictObject({
          id: z.string(),
          address: z.string().nullable(),
          referenceId: z.string().nullable(),
          environmentVariable: z.string().nullable(),
          subscription: subscription.nullable(),
        })
      ),
      accounts: z.array(subscription.extend({ referenceId: z.string().nullable() })),
      places: z.array(
        z.strictObject({
          placeId,
          place: z.discriminatedUnion('kind', [
            z.strictObject({
              kind: z.literal('program'),
              bootId: z.string(),
              pidNamespace: z.string(),
              initStartTime: z.string(),
            }),
            z.strictObject({
              kind: z.literal('worker'),
              hostId: z.string(),
              receiptStoreId: z.string(),
              physicalEpoch: z.string(),
            }),
          ]),
          holders: z.number().int().positive(),
        })
      ),
    }),
  },
  'vault.restore-confirm': {
    ...restoreContract,
    description:
      'Confirm the reviewed settings of one whole restore without issuing any permission.',
    inputSchema: z.strictObject({ restoreId }),
    outputSchema: z.strictObject({ restoreId, confirmedAt: z.iso.datetime() }),
  },
  'vault.restore-declare-place': {
    ...restoreContract,
    description: 'Declare that an earlier computer or container no longer runs the listed holders.',
    credentials: ['local-user', 'user-session'],
    inputSchema: z.strictObject({ restoreId, placeId }),
    outputSchema: z.strictObject({ restoreId, placeId }),
  },
  'vault.status': {
    stability: 'settled',
    description: 'Read redacted vault administration status.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({}).strict(),
    outputSchema: VaultAdminStatusResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'server' },
  },
  'vault.unlock': {
    stability: 'release-coupled',
    description: 'Unlock the configured vault backend.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: VaultAdminUnlockRequestSchema.strict(),
    outputSchema: VaultAdminUnlockResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'server' },
  },
  'vault.lock': {
    stability: 'release-coupled',
    description: 'Lock the configured vault backend.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({}).strict(),
    outputSchema: VaultAdminLockResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'server' },
  },
  'vault.bootstrap-codex-auth': {
    stability: 'settled',
    ...personalLoginContract,
    description: 'Acquire a Codex harness Login owned by the actual human User.',
    inputSchema: VaultAdminBootstrapCodexAuthJsonRequestSchema,
    outputSchema: VaultAdminBootstrapCodexAuthJsonResponseSchema,
    inputSensitivity: 'secret stdin',
  },
  // The native owner validates the profile id with ProviderApiKeyProfileIdSchema so its exact typed refusal and audited no-write outcome stay reachable.
  'vault.provider-api-key-set': {
    stability: 'release-coupled',
    description:
      'Store or replace a provider API key only if its secretRef still matches expectedSecretRef. Pass null for an absent reference.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: SetProviderApiKeyRequestSchema.safeExtend({
      providerId: z.string().min(1),
    }).strict(),
    outputSchema: SetProviderApiKeyResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'server' },
    inputSensitivity: 'secret stdin',
  },
  'vault.secret-reveal': {
    ...showItem,
    target: { kind: 'workspace' },
    inputSchema: z.strictObject({
      workspaceId: WorkspaceIdSchema,
      referenceId: VaultReferenceIdSchema,
      confirmed: z.literal(true),
    }),
  },
  'vault.user-reference-list': {
    ...personalVault,
    description: 'List the personal Vault records you may inspect.',
    inputSchema: userTarget,
    outputSchema: z.strictObject({ items: z.array(personalReference) }),
  },
  'vault.user-use-list': {
    ...personalVault,
    description: 'Read personal Vault use history.',
    inputSchema: userTarget,
    outputSchema: z.strictObject({ vaultUseRecords: z.array(personalUse) }),
  },
  'vault.user-secret-create': {
    ...personalVault,
    description: 'Add an item to your Vault.',
    inputSensitivity: 'secret stdin',
    inputSchema: CreateWorkspaceVaultSecretRequestSchema.safeExtend(userTarget.shape),
    outputSchema: personalReference,
  },
  'vault.user-secret-rotate': {
    ...personalVault,
    description: 'Replace all values of your personal item.',
    inputSensitivity: 'secret stdin',
    inputSchema: RotateWorkspaceVaultSecretRequestSchema.safeExtend(userItem.shape),
    outputSchema: personalReference,
  },
  'vault.user-secret-edit': {
    ...personalVault,
    description: 'Rename your item or narrow its limits.',
    inputSchema: EditWorkspaceVaultSecretRequestSchema.safeExtend(userItem.shape),
    outputSchema: personalReference,
  },
  'vault.user-secret-reveal': {
    ...personalVault,
    ...showItem,
    inputSchema: userItem.extend({ confirmed: z.literal(true) }),
  },
  'vault.user-secret-revoke': {
    ...personalVault,
    description: 'Withdraw a personal item and list Workers that may still have it.',
    inputSchema: userItem,
    outputSchema: z
      .strictObject({
        ...RevokeWorkspaceVaultSecretResponseSchema.shape,
        ...personalReference.shape,
      })
      .omit(workspaceBackupFields)
      .superRefine((value, ctx) => addRawSecretIssues(value, ctx, [])),
  },
  'vault.user-secret-emergency-revoke': {
    ...personalVault,
    credentials: ['local-user', 'user-session'],
    description: 'Withdraw a personal item and stop its Workers.',
    inputSchema: userItem,
    outputSchema: z
      .strictObject({
        ...EmergencyRevokeWorkspaceVaultSecretResponseSchema.shape,
        ...personalReference.shape,
      })
      .omit(workspaceBackupFields)
      .superRefine((value, ctx) => addRawSecretIssues(value, ctx, [])),
  },
  'vault.user-withdrawal-preview': {
    ...personalVault,
    description: 'See who may still have a personal item.',
    inputSchema: userItem,
    outputSchema: z.strictObject({
      workersWithValue: VaultValueExposureSchema,
      workersUsingThroughOpenKit: CredentialHoldersSchema,
    }),
  },
  'vault.share-create': {
    ...personalVault,
    description: 'Consent to Workspace use of your item for this membership.',
    inputSchema: userItem.extend({
      workspaceId: WorkspaceIdSchema,
      audience: shareAudience.optional(),
      workersMayHold: z.boolean().optional(),
      expiresAt: z.string().datetime().optional(),
    }),
    outputSchema: share,
  },
  'vault.share-revoke': {
    ...personalVault,
    description: 'End one consent in your personal Vault.',
    inputSchema: z
      .strictObject({ shareId: z.string().min(1) })
      .superRefine((value, ctx) => addRawSecretIssues(value, ctx, [])),
    outputSchema: share.safeExtend({ keptByTurns: CredentialHoldersSchema }),
  },
  'vault.share-list': {
    ...personalVault,
    description: 'List current and past personal shares.',
    inputSchema: userTarget,
    outputSchema: shares,
  },
  'vault.workspace-share-list': {
    ...personalVault,
    description: 'List current consents for grants in this Workspace.',
    target: { kind: 'workspace' },
    inputSchema: z.strictObject({ workspaceId: WorkspaceIdSchema }),
    outputSchema: shares,
  },
  'vault.secret-create': {
    stability: 'release-coupled',
    description: 'Create a Workspace Vault reference from request-only material.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z
      .object({
        ...CreateWorkspaceVaultSecretRequestShape,
        workspaceId: WorkspaceIdSchema,
      })
      .strict()
      .superRefine(refineSecretMaterialOrFields),
    outputSchema: VaultAdminWorkspaceReferenceSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'workspace' },
    inputSensitivity: 'secret stdin',
  },
  'vault.secret-rotate': {
    stability: 'release-coupled',
    description: 'Rotate Workspace secret material while preserving its reference identity.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z
      .object({
        ...RotateWorkspaceVaultSecretRequestShape,
        workspaceId: WorkspaceIdSchema,
        referenceId: VaultReferenceIdSchema,
      })
      .strict()
      .superRefine(refineSecretMaterialOrFields),
    outputSchema: VaultAdminWorkspaceReferenceSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'workspace' },
    inputSensitivity: 'secret stdin',
  },
  'vault.secret-edit': {
    stability: 'release-coupled',
    description:
      'Edit the display name or strictly narrow limits of an active Workspace secret without replacing its values. Equal or wider limits require full replacement through vault.secret-rotate.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z
      .object({
        ...EditWorkspaceVaultSecretRequestShape,
        workspaceId: WorkspaceIdSchema,
        referenceId: VaultReferenceIdSchema,
      })
      .strict()
      .superRefine((value, ctx) => {
        const parsed = EditWorkspaceVaultSecretRequestSchema.safeParse({
          ...(value.displayName !== undefined ? { displayName: value.displayName } : {}),
          ...(value.workersMayHold !== undefined ? { workersMayHold: value.workersMayHold } : {}),
          ...(value.peopleMaySee !== undefined ? { peopleMaySee: value.peopleMaySee } : {}),
          ...(value.destinations !== undefined ? { destinations: value.destinations } : {}),
          ...(value.expiresAt !== undefined ? { expiresAt: value.expiresAt } : {}),
        });
        if (!parsed.success) {
          for (const issue of parsed.error.issues) {
            ctx.addIssue({
              code: 'custom',
              path: issue.path,
              message: issue.message,
            });
          }
        }
      }),
    outputSchema: VaultAdminWorkspaceReferenceSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'workspace' },
  },
  'vault.secret-revoke': {
    stability: 'release-coupled',
    description:
      'Ordinary withdrawal of a Workspace secret and its dependent grants. Stops no Workers and reports Turns that already hold the value.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z
      .object({ workspaceId: WorkspaceIdSchema, referenceId: VaultReferenceIdSchema })
      .strict(),
    outputSchema: RevokeWorkspaceVaultSecretResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'workspace' },
  },
  'vault.secret-emergency-revoke': {
    stability: 'release-coupled',
    description:
      'Emergency withdrawal of a Workspace secret and its dependent grants. Stops every Worker that has or may have the value and reports stopped and remaining holders. Needs a signed-in person or an administrator Token with the operations delegation.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z
      .object({ workspaceId: WorkspaceIdSchema, referenceId: VaultReferenceIdSchema })
      .strict(),
    outputSchema: EmergencyRevokeWorkspaceVaultSecretResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'workspace' },
  },
  'vault.withdrawal-preview': {
    stability: 'release-coupled',
    description:
      'Preview the impact of withdrawing a Workspace secret or grant, including Workers holding the value, Workers using it through OpenKit, affected Agents and tool servers, and file closure.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: WithdrawalPreviewRequestSchema,
    outputSchema: WithdrawalPreviewResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'workspace' },
  },
  'vault.grant-create': {
    stability: 'release-coupled',
    description:
      'Create a workspace-lifetime grant for a supported sink with optional exact target restrictions.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: CreateWorkspaceVaultGrantRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      actionMcpTarget: ActionMcpGrantTargetSchema.optional(),
    })
      .strict()
      .refine(
        (input) =>
          !input.actionMcpTarget ||
          (!input.targetCapabilityId &&
            !input.targetAgentId &&
            !input.targetLaunchId &&
            (input.injectionPath === undefined || input.injectionPath === 'gateway-only')),
        'A person Action MCP grant requires gateway-only injection and cannot include Worker or legacy MCP targets.'
      ),
    outputSchema: WorkspaceVaultGrantSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'workspace' },
  },
  'vault.grant-narrow': {
    stability: 'settled',
    description:
      'Ordinary withdrawal of a Workspace grant replaced with a strictly narrower grant; stops no Workers and reports Turns that hold the value. Bindings require an explicit update.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: NarrowWorkspaceVaultGrantRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      grantId: VaultGrantIdSchema,
    }).strict(),
    outputSchema: NarrowWorkspaceVaultGrantResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'workspace' },
  },
  'vault.grant-withdraw': {
    stability: 'release-coupled',
    description:
      'Withdraw a Workspace grant on a personal Vault reference without requiring Workspace membership.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema, grantId: VaultGrantIdSchema }).strict(),
    outputSchema: RevokeWorkspaceVaultGrantResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'user' },
    mutationTarget: { kind: 'body-workspace', field: 'workspaceId' },
  },
  'vault.grant-revoke': {
    stability: 'settled',
    description:
      'Ordinary withdrawal of a Workspace grant and its dependent injection projections. Stops no Workers and reports Turns that already hold the value.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema, grantId: VaultGrantIdSchema }).strict(),
    outputSchema: RevokeWorkspaceVaultGrantResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'workspace' },
  },
  'vault.reference-rebind': {
    stability: 'release-coupled',
    description:
      'Create a new Vault item from an unbound Workspace reference. The original stays unbound.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: VaultAdminRebindWorkspaceReferenceRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      referenceId: VaultReferenceIdSchema,
    }).strict(),
    outputSchema: VaultAdminRebindWorkspaceReferenceResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'workspace' },
    inputSensitivity: 'secret stdin',
  },
  'vault.reference-list': {
    stability: 'release-coupled',
    description: 'List redacted vault references for one workspace.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: VaultAdminListWorkspaceReferencesResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'workspace' },
  },
  'vault.grant-list': {
    stability: 'settled',
    description: 'List non-secret vault grants for one workspace.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: ListWorkspaceVaultGrantsResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'workspace' },
  },
  'vault.use-list': {
    stability: 'release-coupled',
    description: 'List redacted vault use records for one workspace.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: ListWorkspaceVaultUseRecordsResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'workspace' },
  },
  'vault.server-use-list': {
    stability: 'release-coupled',
    description: 'List redacted server vault use records.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({}).strict(),
    outputSchema: ListServerVaultUseRecordsResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    target: { kind: 'server' },
  },
} as const satisfies Record<string, OperationDefinition>;
