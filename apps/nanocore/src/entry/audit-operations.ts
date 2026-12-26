import type { GOVERNANCE_OPERATION_DEFINITIONS, OperationInput } from '@openkit/app-api-schemas';
import { TimelineEvidenceFilterSchema } from '@openkit/app-api-schemas';
import { AuditEventIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { type AuditPage, projectPublicAuditEvent, readAuditPage } from '../audit-events.js';
import { decodeContinuation, encodeContinuation, evidenceFilter } from '../evidence-paging.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';

const Continuation = z.tuple([
  z.literal('audit'),
  WorkspaceIdSchema.nullable(),
  TimelineEvidenceFilterSchema,
  z.string(),
  AuditEventIdSchema,
]);

type AuditFamily = Pick<
  FamilyImplementations<typeof GOVERNANCE_OPERATION_DEFINITIONS>,
  'audit.workspace-list' | 'audit.server-list'
>;

/**
 * Audit lists, newest first. The Workspace list includes the server events that name that
 * Workspace. An event of a Thread the caller may not see, or whose Thread cannot be read, is left out.
 */
export function createAuditOperations(dataRoot: string): AuditFamily {
  const page = async (
    workspaceId: string | null,
    input: OperationInput<'audit.server-list'>,
    context: AdmittedOperationContext
  ) => {
    const position = decodeContinuation(
      input.cursor,
      Continuation,
      ([, scope]) => scope === workspaceId
    );
    const filter = evidenceFilter(input, position?.[2]);
    const { events, more }: AuditPage = await readAuditPage(dataRoot, workspaceId, context.caller, {
      filter,
      ...(position ? { after: { createdAt: position[3], id: position[4] } } : {}),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    });
    const last = events.at(-1);
    return {
      auditEvents: events.map(projectPublicAuditEvent),
      nextCursor:
        last && more
          ? encodeContinuation(['audit', workspaceId, filter, last.createdAt ?? '', last.id])
          : null,
    };
  };
  return {
    'audit.workspace-list': async ({ workspaceId, ...input }, context) => ({
      workspaceId,
      ...(await page(workspaceId, input, context)),
    }),
    'audit.server-list': (input, context) => page(null, input, context),
  };
}
