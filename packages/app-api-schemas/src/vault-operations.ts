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
  binding: 'json',
  returnsOneTimeSecret: false,
  successStatus: 200,
  credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
  scope: { kind: 'user' },
  target: { kind: 'user' },
  policyOperation: 'vault.admin',
} as const;
const personalLoginInterception = {
  stages: ['propose', 'decide', 'commit', 'completed'],
  modes: ['gate', 'observe'],
  participantKinds: ['deterministic'],
  gateResults: ['allow', 'deny'],
  gateFailures: ['error'],
} as const;

const restoreContract = {
  stability: 'release-coupled',
  binding: 'json',
  returnsOneTimeSecret: false,
  successStatus: 200,
  credentials: ['local-user', 'user-session', 'deployment-administrator'],
  scope: { kind: 'server' },
  target: { kind: 'server' },
  policyOperation: 'api.call',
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
  binding: 'json',
  successStatus: 200,
  mutating: true,
  policyOperation: 'vault.reveal',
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
    mutating: false,
    insertionPoints: { ...personalLoginInterception, crossings: ['admission', 'disclosure'] },
  },
  'vault.login-quarantine': {
    stability: 'release-coupled',
    ...personalLoginContract,
    description:
      'Restrict an owned active harness Login without revoking its material or grants, stop holders, and report remaining holders.',
    inputSchema: VaultLoginReferenceRequestSchema,
    outputSchema: QuarantineVaultLoginResponseSchema,
    mutating: true,
    insertionPoints: { ...personalLoginInterception, crossings: ['admission', 'mutation'] },
  },
  'vault.login-release': {
    stability: 'release-coupled',
    ...personalLoginContract,
    description:
      'Clear Login quarantine only; this does not prove health, repair refresh, grant use or activate it.',
    inputSchema: VaultLoginReferenceRequestSchema,
    outputSchema: VaultLoginViewSchema,
    mutating: true,
    insertionPoints: { ...personalLoginInterception, crossings: ['admission', 'mutation'] },
  },
  'vault.binding-deliver': {
    stability: 'release-coupled',
    description:
      'Read the proof that a Worker got one version of a secret in its file. This delivers nothing: OpenKit gives a Worker its secrets when it starts the Worker.',
    binding: 'json',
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
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'bindingThreadId', missing: 'not-found' },
    policyOperation: 'vault.use',
    mutating: true,
    insertionPoints: {
      crossings: ['admission', 'disclosure', 'mutation'],
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
    },
  },
  'vault.binding-replace': {
    stability: 'release-coupled',
    description:
      'Replace one credential binding with current authorized material; native Login requires exact trusted predecessor correlation.',
    binding: 'json',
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
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'bindingThreadId', missing: 'not-found' },
    policyOperation: 'vault.use',
    mutating: true,
    insertionPoints: {
      crossings: ['disclosure', 'mutation'],
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
    },
  },
  'vault.binding-revoke': {
    stability: 'release-coupled',
    description:
      'Take a secret back from the one Worker that got it at its start. OpenKit records the stop request, stops that Worker, and reports stopped and remaining holders. The grant stays, so the next Worker gets the secret again.',
    binding: 'json',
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
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'bindingThreadId', missing: 'not-found' },
    policyOperation: 'vault.use',
    mutating: true,
    insertionPoints: {
      crossings: ['mutation'],
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
    },
  },
  'vault.grant-request': {
    stability: 'settled',
    description: 'Request exact supported credential-use authority without issuing a grant.',
    binding: 'json',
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
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'workspace.write',
    mutating: true,
  },
  'vault.grant-request-list': {
    stability: 'settled',
    description: 'Review supported grant requests on one visible Thread.',
    binding: 'json',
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
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'thread.read',
    mutating: false,
  },
  'vault.grant-issue': {
    stability: 'settled',
    description: 'Issue one grant from an approved exact request after current-authority checks.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: IssueRequestedVaultGrantSchema,
    outputSchema: VaultGrantRequestViewSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' },
    policyOperation: 'vault.admin',
    mutating: true,
    insertionPoints: {
      crossings: ['admission', 'mutation'],
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
    },
  },
  'vault.restore-status': {
    ...restoreContract,
    description: 'Review the latest whole restore, its provider settings and earlier holders.',
    mutating: false,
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
    mutating: true,
    inputSchema: z.strictObject({ restoreId }),
    outputSchema: z.strictObject({ restoreId, confirmedAt: z.iso.datetime() }),
  },
  'vault.restore-declare-place': {
    ...restoreContract,
    description: 'Declare that an earlier computer or container no longer runs the listed holders.',
    credentials: ['local-user', 'user-session'],
    mutating: true,
    inputSchema: z.strictObject({ restoreId, placeId }),
    outputSchema: z.strictObject({ restoreId, placeId }),
  },
  'vault.status': {
    stability: 'settled',
    description: 'Read redacted vault administration status.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({}).strict(),
    outputSchema: VaultAdminStatusResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating: false,
  },
  'vault.unlock': {
    stability: 'release-coupled',
    description: 'Unlock the configured vault backend.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: VaultAdminUnlockRequestSchema.strict(),
    outputSchema: VaultAdminUnlockResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating: true,
  },
  'vault.lock': {
    stability: 'release-coupled',
    description: 'Lock the configured vault backend.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({}).strict(),
    outputSchema: VaultAdminLockResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating: true,
  },
  'vault.bootstrap-codex-auth': {
    stability: 'settled',
    ...personalLoginContract,
    description: 'Acquire a Codex harness Login owned by the actual human User.',
    inputSchema: VaultAdminBootstrapCodexAuthJsonRequestSchema,
    outputSchema: VaultAdminBootstrapCodexAuthJsonResponseSchema,
    mutating: true,
    inputSensitivity: 'secret stdin',
    insertionPoints: { ...personalLoginInterception, crossings: ['admission', 'mutation'] },
  },
  // The native owner validates the profile id with ProviderApiKeyProfileIdSchema so its exact typed refusal and audited no-write outcome stay reachable.
  'vault.provider-api-key-set': {
    stability: 'release-coupled',
    description:
      'Store or replace a provider API key only if its secretRef still matches expectedSecretRef. Pass null for an absent reference.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: SetProviderApiKeyRequestSchema.safeExtend({
      providerId: z.string().min(1),
    }).strict(),
    outputSchema: SetProviderApiKeyResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating: true,
    inputSensitivity: 'secret stdin',
  },
  'vault.secret-reveal': {
    ...showItem,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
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
    policyOperation: 'vault.read',
    mutating: false,
    inputSchema: userTarget,
    outputSchema: z.strictObject({ items: z.array(personalReference) }),
  },
  'vault.user-use-list': {
    ...personalVault,
    description: 'Read personal Vault use history.',
    policyOperation: 'vault.read',
    mutating: false,
    inputSchema: userTarget,
    outputSchema: z.strictObject({ vaultUseRecords: z.array(personalUse) }),
  },
  'vault.user-secret-create': {
    ...personalVault,
    description: 'Add an item to your Vault.',
    policyOperation: 'vault.write',
    mutating: true,
    inputSensitivity: 'secret stdin',
    inputSchema: CreateWorkspaceVaultSecretRequestSchema.safeExtend(userTarget.shape),
    outputSchema: personalReference,
  },
  'vault.user-secret-rotate': {
    ...personalVault,
    description: 'Replace all values of your personal item.',
    policyOperation: 'vault.write',
    mutating: true,
    inputSensitivity: 'secret stdin',
    inputSchema: RotateWorkspaceVaultSecretRequestSchema.safeExtend(userItem.shape),
    outputSchema: personalReference,
  },
  'vault.user-secret-edit': {
    ...personalVault,
    description: 'Rename your item or narrow its limits.',
    policyOperation: 'vault.write',
    mutating: true,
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
    policyOperation: 'vault.withdraw',
    mutating: true,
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
    policyOperation: 'vault.withdraw',
    mutating: true,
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
    policyOperation: 'vault.withdraw',
    mutating: false,
    inputSchema: userItem,
    outputSchema: z.strictObject({
      workersWithValue: VaultValueExposureSchema,
      workersUsingThroughOpenKit: CredentialHoldersSchema,
    }),
  },
  'vault.share-create': {
    ...personalVault,
    description: 'Consent to Workspace use of your item for this membership.',
    policyOperation: 'vault.write',
    mutating: true,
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
    policyOperation: 'vault.withdraw',
    mutating: true,
    inputSchema: z
      .strictObject({ shareId: z.string().min(1) })
      .superRefine((value, ctx) => addRawSecretIssues(value, ctx, [])),
    outputSchema: share.safeExtend({ keptByTurns: CredentialHoldersSchema }),
  },
  'vault.share-list': {
    ...personalVault,
    description: 'List current and past personal shares.',
    policyOperation: 'vault.read',
    mutating: false,
    inputSchema: userTarget,
    outputSchema: shares,
  },
  'vault.workspace-share-list': {
    ...personalVault,
    description: 'List current consents for grants in this Workspace.',
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.admin',
    mutating: false,
    inputSchema: z.strictObject({ workspaceId: WorkspaceIdSchema }),
    outputSchema: shares,
  },
  'vault.secret-create': {
    stability: 'release-coupled',
    description: 'Create a Workspace Vault reference from request-only material.',
    binding: 'json',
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
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.write',
    mutating: true,
    inputSensitivity: 'secret stdin',
  },
  'vault.secret-rotate': {
    stability: 'release-coupled',
    description: 'Rotate Workspace secret material while preserving its reference identity.',
    binding: 'json',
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
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.write',
    mutating: true,
    inputSensitivity: 'secret stdin',
  },
  'vault.secret-edit': {
    stability: 'release-coupled',
    description:
      'Edit the display name or strictly narrow limits of an active Workspace secret without replacing its values. Equal or wider limits require full replacement through vault.secret-rotate.',
    binding: 'json',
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
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.write',
    mutating: true,
  },
  'vault.secret-revoke': {
    stability: 'release-coupled',
    description:
      'Ordinary withdrawal of a Workspace secret and its dependent grants. Stops no Workers and reports Turns that already hold the value.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z
      .object({ workspaceId: WorkspaceIdSchema, referenceId: VaultReferenceIdSchema })
      .strict(),
    outputSchema: RevokeWorkspaceVaultSecretResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.withdraw',
    mutating: true,
  },
  'vault.secret-emergency-revoke': {
    stability: 'release-coupled',
    description:
      'Emergency withdrawal of a Workspace secret and its dependent grants. Stops every Worker that has or may have the value and reports stopped and remaining holders. Needs a signed-in person or an administrator Token with the operations delegation.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z
      .object({ workspaceId: WorkspaceIdSchema, referenceId: VaultReferenceIdSchema })
      .strict(),
    outputSchema: EmergencyRevokeWorkspaceVaultSecretResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.withdraw',
    mutating: true,
  },
  'vault.withdrawal-preview': {
    stability: 'release-coupled',
    description:
      'Preview the impact of withdrawing a Workspace secret or grant, including Workers holding the value, Workers using it through OpenKit, affected Agents and tool servers, and file closure.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: WithdrawalPreviewRequestSchema,
    outputSchema: WithdrawalPreviewResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.withdraw',
    mutating: false,
  },
  'vault.grant-create': {
    stability: 'release-coupled',
    description:
      'Create a workspace-lifetime grant for a supported sink with optional exact target restrictions.',
    binding: 'json',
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
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.admin',
    mutating: true,
  },
  'vault.grant-narrow': {
    stability: 'settled',
    description:
      'Ordinary withdrawal of a Workspace grant replaced with a strictly narrower grant; stops no Workers and reports Turns that hold the value. Bindings require an explicit update.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: NarrowWorkspaceVaultGrantRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      grantId: VaultGrantIdSchema,
    }).strict(),
    outputSchema: NarrowWorkspaceVaultGrantResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.admin',
    mutating: true,
  },
  'vault.grant-withdraw': {
    stability: 'release-coupled',
    description:
      'Withdraw a Workspace grant on a personal Vault reference without requiring Workspace membership.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema, grantId: VaultGrantIdSchema }).strict(),
    outputSchema: RevokeWorkspaceVaultGrantResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'user' },
    target: { kind: 'user' },
    mutationTarget: { kind: 'body-workspace', field: 'workspaceId' },
    policyOperation: 'vault.admin',
    mutating: true,
    insertionPoints: {
      crossings: ['admission', 'mutation'],
      stages: ['propose', 'decide', 'commit', 'completed'],
      modes: ['gate', 'observe'],
      participantKinds: ['deterministic'],
      gateResults: ['allow', 'deny'],
      gateFailures: ['error'],
    },
  },
  'vault.grant-revoke': {
    stability: 'settled',
    description:
      'Ordinary withdrawal of a Workspace grant and its dependent injection projections. Stops no Workers and reports Turns that already hold the value.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema, grantId: VaultGrantIdSchema }).strict(),
    outputSchema: RevokeWorkspaceVaultGrantResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.withdraw',
    mutating: true,
  },
  'vault.reference-rebind': {
    stability: 'release-coupled',
    description:
      'Create a new Vault item from an unbound Workspace reference. The original stays unbound.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: VaultAdminRebindWorkspaceReferenceRequestSchema.safeExtend({
      workspaceId: WorkspaceIdSchema,
      referenceId: VaultReferenceIdSchema,
    }).strict(),
    outputSchema: VaultAdminRebindWorkspaceReferenceResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.write',
    mutating: true,
    inputSensitivity: 'secret stdin',
  },
  'vault.reference-list': {
    stability: 'release-coupled',
    description: 'List redacted vault references for one workspace.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: VaultAdminListWorkspaceReferencesResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.read',
    mutating: false,
  },
  'vault.grant-list': {
    stability: 'settled',
    description: 'List non-secret vault grants for one workspace.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: ListWorkspaceVaultGrantsResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'vault.read',
    mutating: false,
  },
  'vault.use-list': {
    stability: 'release-coupled',
    description: 'List redacted vault use records for one workspace.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({ workspaceId: WorkspaceIdSchema }).strict(),
    outputSchema: ListWorkspaceVaultUseRecordsResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'audit.read',
    mutating: false,
  },
  'vault.server-use-list': {
    stability: 'release-coupled',
    description: 'List redacted server vault use records.',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z.object({}).strict(),
    outputSchema: ListServerVaultUseRecordsResponseSchema,
    credentials: ['local-user', 'user-session', 'user-bearer', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'api.call',
    mutating: false,
  },
} as const satisfies Record<string, OperationDefinition>;
