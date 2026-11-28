import { WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { OperationDefinition } from './operation-contract.js';

/** The first invariant set owned by Product Integrity Check. */
export const IntegrityInvariantNameSchema = z.enum([
  'usage-attribution',
  'terminal-turn-consistency',
]);

/** Authority-bearing selectors reject unknown fields, names, and duplicate selections. */
export const IntegrityWorkspaceCheckRequestSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    names: z
      .array(IntegrityInvariantNameSchema)
      .min(1)
      .refine((names) => new Set(names).size === names.length, 'Duplicate invariant name.')
      .optional(),
  })
  .strict();

const invariantIdentity = { name: IntegrityInvariantNameSchema };
const emptyRefs = z.array(z.string().min(1)).length(0);

/** Descriptive results discard additive fields but keep the status/reason pairs closed. */
export const IntegrityInvariantResultSchema = z.discriminatedUnion('status', [
  z.object({
    ...invariantIdentity,
    status: z.literal('pass'),
    reason: z.never().optional(),
    recordRefs: emptyRefs,
  }),
  z.object({
    ...invariantIdentity,
    status: z.literal('fail'),
    reason: z.literal('violated'),
    recordRefs: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    ...invariantIdentity,
    status: z.literal('unknown'),
    reason: z.enum(['incomplete', 'unreadable']),
    recordRefs: emptyRefs,
  }),
]);

/** One current descriptive response; the evaluator owns selection order and the outcome fold. */
export const IntegrityWorkspaceCheckResponseSchema = z.object({
  scope: z.object({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema }),
  outcome: z.enum(['pass', 'fail', 'unknown']),
  results: z
    .array(IntegrityInvariantResultSchema)
    .min(1)
    .max(2)
    .refine(
      (results) => new Set(results.map((result) => result.name)).size === results.length,
      'Duplicate invariant result.'
    ),
});

/**
 * Sole integrity declaration, not composed until the bounded read-only handler is available.
 * Product Integrity Check #229 tracks native admission, evaluation, and fixture coverage.
 */
export const INTEGRITY_OPERATION_DEFINITIONS = {
  'integrity.workspace.check': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    description: 'Check retained Workspace usage attribution and terminal Turn consistency.',
    inputSchema: IntegrityWorkspaceCheckRequestSchema,
    outputSchema: IntegrityWorkspaceCheckResponseSchema,
    credentials: ['local-user', 'user-session', 'deployment-administrator'],
    scope: { kind: 'body-workspace', field: 'workspaceId' },
    target: { kind: 'workspace' },
    policyOperation: 'audit.read',
    mutating: false,
  },
} as const satisfies Record<string, OperationDefinition>;
