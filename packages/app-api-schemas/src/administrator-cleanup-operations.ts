import { AttemptAbandonmentScopeSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { AdministratorCleanupReadResponseSchema } from './administrator-cleanup.js';
import type { OperationDefinition } from './operation-contract.js';

/**
 * Explicit scoped abandonment. `administration.cleanup-read` shows the revision and the complete
 * scopes of each attempt that can be abandoned; the request repeats exactly what it showed.
 */
export const AdministratorAttemptAbandonInputSchema = z
  .object({
    attemptId: z.string().min(1).max(256),
    expectedRevision: z.number().int().positive().safe(),
    scopes: z.array(AttemptAbandonmentScopeSchema).min(1).max(5),
  })
  .strict();

/**
 * What the abandonment did. The receipt names the attempt and the Audit event that proves it. The
 * remaining scopes are physical claims that stay held until the Host proves their end.
 */
export const AdministratorAttemptAbandonOutputSchema = z
  .object({
    receipt: z
      .object({
        execution: z
          .object({
            owner: z.object({ kind: z.literal('server') }).strict(),
            executionId: z.string().min(1).max(128),
          })
          .strict(),
        stepId: z.string().min(1).max(160),
      })
      .strict(),
    remainingScopeRefs: z.array(z.string().min(1).max(512)).max(5),
  })
  .strict();

/** Current administrator-only observations; source owners retain all cleanup authority. */
export const ADMINISTRATOR_CLEANUP_OPERATION_DEFINITIONS = {
  'administration.cleanup-read': {
    stability: 'settled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Read bounded cleanup observations from current canonical records.',
    inputSchema: z.object({}).strict(),
    outputSchema: AdministratorCleanupReadResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'server' },
    target: { kind: 'server' },
    policyOperation: 'audit.read',
    mutating: false,
  },
  'administration.attempt-abandon': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Abandon a fenced execution attempt for explicitly selected scopes.',
    inputSchema: AdministratorAttemptAbandonInputSchema,
    outputSchema: AdministratorAttemptAbandonOutputSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: {
      kind: 'opaque-child-workspace',
      childOwner: 'scheduler-attempt',
      childField: 'attemptId',
    },
    target: { kind: 'server', family: 'administration' },
    policyOperation: 'deployment.recover',
    mutating: true,
  },
} as const satisfies Record<string, OperationDefinition>;
