import type {
  ActionLink,
  GOVERNANCE_OPERATION_DEFINITIONS,
  OperationInput,
} from '@openkit/app-api-schemas';
import { TimelineEvidenceFilterSchema } from '@openkit/app-api-schemas';
import { isGeneralConnectorDeclaration } from '@openkit/config-schema/action-declaration';
import { AuditEventIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { type AuditPage, projectPublicAuditEvent, readAuditPage } from '../audit-events.js';
import { retainedGeneralConnectorDigest } from '../catalog/connector-compiler.js';
import { readServerCatalogOffMain } from '../catalog/connector-review.js';
import { decodeContinuation, encodeContinuation, evidenceFilter } from '../evidence-paging.js';
import { actionApprovalOperations } from '../history/action-approval-operations.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';
import { CORE_CALLER } from '../storage/storage-caller.js';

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

/** Names, never values, from the exact retained declaration. A later selection is irrelevant. */
async function namedActions(dataRoot: string, links: readonly ActionLink[], signal?: AbortSignal) {
  if (!links.some((link) => link.pin)) return [...links];
  const catalog = await readServerCatalogOffMain(dataRoot, CORE_CALLER, signal, {
    confirmedTargetKinds: ['connector'],
  }).catch(() => null);
  return links.map((link) => {
    if (!link.pin) return link;
    const { key, version } = link.pin;
    const matches = catalog?.connectors?.versions.filter(
      (row) => row.entryId === key.entryId && row.digest === version
    );
    const declaration = matches?.length === 1 ? matches[0]?.declaration : undefined;
    if (!declaration || !isGeneralConnectorDeclaration(declaration)) return link;
    try {
      if (retainedGeneralConnectorDigest(declaration) !== version) return link;
    } catch {
      return link;
    }
    const action = declaration.actions.find((member) => member.id === key.actionId);
    return action && action.effect === (link.operation === 'action.read' ? 'read' : 'write')
      ? { ...link, targetKeys: [...action.targets] }
      : link;
  });
}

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
    const { events, more, actionLinks }: AuditPage = await readAuditPage(
      dataRoot,
      workspaceId,
      context.caller,
      {
        filter,
        ...(position ? { after: { createdAt: position[3], id: position[4] } } : {}),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      },
      actionApprovalOperations.ops.auditPage
    );
    const last = events.at(-1);
    return {
      actionLinks: actionLinks ?? [],
      auditEvents: events.map(projectPublicAuditEvent),
      nextCursor:
        last && more
          ? encodeContinuation(['audit', workspaceId, filter, last.createdAt ?? '', last.id])
          : null,
    };
  };
  return {
    'audit.workspace-list': async ({ workspaceId, ...input }, context) => {
      const { actionLinks, ...result } = await page(workspaceId, input, context);
      return {
        workspaceId,
        ...result,
        actionLinks: await namedActions(dataRoot, actionLinks, context.signal),
      };
    },
    'audit.server-list': async (input, context) => {
      const { auditEvents, nextCursor } = await page(null, input, context);
      return { auditEvents, nextCursor };
    },
  };
}
