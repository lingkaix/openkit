import { z } from 'zod';

const identity = z.string().min(1);
export const SandboxTurnAdmissionSchema = z.strictObject({
  workspaceId: identity,
  dbGeneration: z.number().int().positive(),
  threadId: identity,
  turnId: identity,
  attemptId: identity,
  incarnationId: identity,
  harnessInstanceId: identity,
  bindingId: identity,
  harnessKind: identity,
  requestedSession: identity.nullable(),
  sourceReportRunId: identity.nullable(),
  expectedThreadRevision: z.number().int().positive(),
  expectedTurnRevision: z.number().int().positive(),
  operationId: z.string().regex(/^[0-9a-f]{64}$/),
  sequence: z.number().int().nonnegative(),
  claimDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  deadlineAt: z.string().datetime(),
  kind: z.enum(['join', 'bind']),
});

export type SandboxTurnAdmission = z.infer<typeof SandboxTurnAdmissionSchema>;
