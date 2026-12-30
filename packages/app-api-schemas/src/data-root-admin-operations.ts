import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';
import {
  DataRootBackupCreateResponseSchema,
  DataRootBackupVerifyRequestSchema,
  DataRootBackupVerifyResponseSchema,
  StorageLayoutReportResponseSchema,
} from './storage.js';

/** Release-authored data root admin contracts; execution and current administrator authority stay in NanoCore. */
export const DATA_ROOT_ADMIN_OPERATION_DEFINITIONS = {
  'backup.create': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description:
      'Create a hot data-root backup with server-managed local handles and declared coverage.',
    inputSchema: z.object({}).strict(),
    outputSchema: DataRootBackupCreateResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'deployment' },
  },
  'backup.verify': {
    stability: 'settled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Verify a server-managed data-root backup and its exact inventory.',
    inputSchema: DataRootBackupVerifyRequestSchema.strict(),
    outputSchema: DataRootBackupVerifyResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'deployment' },
  },
  'storage.layout-report': {
    stability: 'release-coupled',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read the deployment storage layout report.',
    inputSchema: z.object({}).strict(),
    outputSchema: StorageLayoutReportResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    target: { kind: 'deployment' },
  },
} as const satisfies Record<string, OperationDefinition>;
