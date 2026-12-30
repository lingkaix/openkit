import { ExistingConfigReadSetSchema } from '@openkit/config-schema/config-identity';
import {
  CreateWorkspaceRequestSchema,
  UpdateWorkspaceRequestSchema,
  WorkspaceIdSchema,
  WorkspaceRecordSchema,
  WorkspaceResourcesResponseSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { CascadeAffectedSummarySchema, CascadeConfirmationDigestSchema } from './cascade.js';
import { WorkspaceDashboardResponseSchema } from './dashboard.js';
import type { OperationDefinition } from './operation-contract.js';
import {
  ListAuthorizedWorkspacesResponseSchema,
  RemainingBackupIdsSchema,
  WorkspaceReadResponseSchema,
} from './workspace-sharing.js';

/** Credentials already used by the public Workspace, Thread and Turn families. */
const publicCredentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
] as const;

const workspaceSelector = { workspaceId: WorkspaceIdSchema };
const lifecycleCommand = {
  stability: 'release-coupled',
  binding: 'json',
  returnsOneTimeSecret: false,
  successStatus: 200,
  outputSchema: z.strictObject({
    ...workspaceSelector,
    state: z.enum(['active', 'archiving', 'archived', 'deleted']),
  }),
  credentials: publicCredentials,
  scope: { kind: 'body-workspace', field: 'workspaceId' },
  target: { kind: 'workspace' },
  policyOperation: 'workspace.lifecycle',
  mutating: true,
} as const;

/** Workspace commands, viewer reads and candidate-first discovery retain their existing owners. */
export const WORKSPACE_OPERATION_DEFINITIONS = {
  'workspace.create': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    description: 'Create one actor-owned Workspace with exact command replay.',
    inputSchema: CreateWorkspaceRequestSchema.strict(),
    outputSchema: WorkspaceRecordSchema,
    credentials: publicCredentials,
    scope: { kind: 'user' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.write',
    mutating: true,
    successStatus: 201,
  },
  'workspace.read': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one Workspace with viewer-visible counts.',
    inputSchema: z.object(workspaceSelector).strict(),
    outputSchema: WorkspaceReadResponseSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.read',
    mutating: false,
  },
  'workspace.update': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Update one Workspace with exact command replay.',
    inputSchema: UpdateWorkspaceRequestSchema.omit({ status: true })
      .extend({ ...workspaceSelector, expectedReadSet: ExistingConfigReadSetSchema.optional() })
      .strict()
      .refine((input) => (input.channels === 'on') === (input.expectedReadSet !== undefined), {
        path: ['expectedReadSet'],
        message: 'A reviewed settings read set is required only to allow Channels.',
      }),
    outputSchema: WorkspaceRecordSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.lifecycle',
    mutating: true,
  },
  'workspace.restore-confirm': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Confirm one Workspace restore after checking the credentials. This gives back no permission.',
    inputSchema: z.strictObject({
      ...workspaceSelector,
      restoreId: z.string().regex(/^[0-9a-f]{64}(?![\s\S])/),
    }),
    outputSchema: z.strictObject({
      ...workspaceSelector,
      restoreId: z.string(),
      confirmedAt: z.iso.datetime(),
    }),
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.lifecycle',
    mutating: true,
  },
  'workspace.archive': {
    ...lifecycleCommand,
    outputSchema: lifecycleCommand.outputSchema.extend({
      deletionPending: z.boolean().optional(),
      remainingBackupIds: RemainingBackupIdsSchema,
      affected: CascadeAffectedSummarySchema.optional(),
    }),
    description: 'Close Workspace admission and drain it. Optionally delete it after archive.',
    inputSchema: z.strictObject({
      ...workspaceSelector,
      deleteAfter: z.boolean().optional(),
      confirmCascadeDigest: CascadeConfirmationDigestSchema.optional(),
    }),
  },
  'workspace.unarchive': {
    ...lifecycleCommand,
    description: 'Reopen an archived Workspace or cancel its outstanding archive drain.',
    inputSchema: z.strictObject(workspaceSelector),
  },
  'workspace.dashboard': {
    stability: 'settled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one Workspace dashboard with viewer-visible work and artifacts.',
    inputSchema: z.object(workspaceSelector).strict(),
    outputSchema: WorkspaceDashboardResponseSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.read',
    mutating: false,
  },
  'workspace.list': {
    remoteMcp: 'native',
    stability: 'settled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'List authorized Workspaces with effective access and revisions.',
    inputSchema: z.object({}).strict(),
    outputSchema: ListAuthorizedWorkspacesResponseSchema,
    credentials: publicCredentials,
    scope: { kind: 'authorized-workspace-set' },
    target: { kind: 'authorized-workspaces' },
    policyOperation: 'workspace.read',
    mutating: false,
  },
  'workspace.resources': {
    stability: 'settled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read one Workspace resource bundle.',
    inputSchema: z.object(workspaceSelector).strict(),
    outputSchema: WorkspaceResourcesResponseSchema,
    credentials: publicCredentials,
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'workspace.read',
    mutating: false,
  },
} as const satisfies Record<string, OperationDefinition>;
