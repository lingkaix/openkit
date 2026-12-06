import { z } from 'zod';
import { SandboxIncarnationIdSchema, WorkspaceIdSchema } from './ids.js';

/** Original incarnation shared by the retained reservation and its Workspace owner. */
export const SandboxParticipantIncarnationSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  dbGeneration: z.number().int().positive().safe(),
  sandboxId: z.string().regex(/^nh-[a-z2-7]{16}$/),
  incarnationId: SandboxIncarnationIdSchema,
});
