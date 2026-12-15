import { AuditEventSchema, UserIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { CommandReceiptSchema } from './control-store-admission-codecs.js';

const serverAudit = AuditEventSchema.strict().extend({
  workspaceId: z.null(),
  category: z.literal('knowledge'),
  action: z.enum([
    'knowledge.notebook.admit',
    'knowledge.notebook.initialize',
    'knowledge.notebook.update',
    'knowledge.proposal.decide',
    'knowledge.source.register',
  ]),
  createdAt: z.string().datetime(),
  occurredAt: z.string().datetime(),
});

/** Server Audit publication remains its own original scoped effect; receipts use ControlAdmission. */
export const ControlScopedNotebookSqlInputSchema = z.strictObject({
  action: z.literal('server-audit'),
  event: serverAudit,
});
export type ControlScopedNotebookSqlInput = z.infer<typeof ControlScopedNotebookSqlInputSchema>;

const audit = {
  userId: UserIdSchema,
  event: AuditEventSchema.strict().extend({
    workspaceId: z.null(),
    category: z.literal('knowledge'),
    outcome: z.literal('succeeded'),
    createdAt: z.string().datetime(),
    occurredAt: z.string().datetime(),
  }),
};

/** Each variant is exactly one native Unit. Git publication remains between admit and complete. */
export const UserNotebookStageSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('admit'), ...audit }),
  z.strictObject({ kind: z.literal('initialize'), ...audit }),
  z.strictObject({ kind: z.literal('review'), ...audit }),
  z.strictObject({ kind: z.literal('complete'), ...audit, receipt: CommandReceiptSchema }),
  z.strictObject({
    kind: z.literal('maintenance'),
    userId: UserIdSchema,
    receipt: CommandReceiptSchema,
  }),
]);
export type UserNotebookStage = z.infer<typeof UserNotebookStageSchema>;
