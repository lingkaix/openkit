import { TurnIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import {
  GetAgentEnvironmentPackageSnapshotResponseSchema,
  ListAgentEnvironmentPackageSnapshotsResponseSchema,
} from './agent-environment.js';
import type { OperationDefinition } from './operation-contract.js';

/** Existing public read credentials; server scope still requires current administrator authority. */
const publicCredentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
] as const;

/** Complete logical inputs and retained redacted outputs for the environment reads. */
export const ENVIRONMENT_OPERATION_DEFINITIONS = {
  'environment.snapshot-list': {
    stability: 'settled',
    description:
      'List durable Agent Environment Package snapshots of a Workspace, or only those of one Turn.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z
      .object({ workspaceId: WorkspaceIdSchema, turnId: TurnIdSchema.optional() })
      .strict(),
    outputSchema: ListAgentEnvironmentPackageSnapshotsResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
  'environment.snapshot-read': {
    stability: 'release-coupled',
    description: 'Read one Agent Environment Package snapshot.',
    returnsOneTimeSecret: false,
    successStatus: 200,
    inputSchema: z
      .object({ workspaceId: WorkspaceIdSchema, snapshotId: z.string().min(1) })
      .strict(),
    outputSchema: GetAgentEnvironmentPackageSnapshotResponseSchema,
    credentials: publicCredentials,
    target: { kind: 'workspace' },
  },
} as const satisfies Record<string, OperationDefinition>;
