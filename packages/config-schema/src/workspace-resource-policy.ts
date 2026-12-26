import { type PolicyDocumentV1, PolicyDocumentV1Schema, ThreadIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { ProductOperationSchema } from './product-policy.js';

/** Readers must understand the common Policy restrictions before exposing content. */
export const WORKSPACE_RESOURCE_POLICY_FEATURE = 'openkit.workspace-resource-policy.v1';

/** Transient request selector; authority lives only in the scope-owned Policy document. */
export const WorkspacePolicyResourceSchema = z
  .object({ family: z.literal('thread'), id: ThreadIdSchema })
  .strict();

/** Current recipient binding used by portable import admission, never a retained grant grammar. */
export type WorkspacePolicySubject =
  | { readonly kind: 'user'; readonly userId: string }
  | { readonly kind: 'agent'; readonly userId: string; readonly agentId: string };

/** Native Workspace constraints on the shared grammar; parsing supplies no current author authority. */
export const WorkspacePolicyDocumentSchema = PolicyDocumentV1Schema.superRefine((document, ctx) => {
  const boundaries = new Set<string>();
  const permissions: string[] = [];
  for (const [index, statement] of document.statements.entries()) {
    const invalid = (unavailableOperation = false) =>
      ctx.addIssue({
        code: 'custom',
        path: ['statements', index],
        ...(unavailableOperation ? { params: { unavailableWorkspaceOperation: true } } : {}),
        message: 'Unsupported Workspace Policy scope, constraint or boundary.',
      });
    if (statement.kind !== 'permission' && statement.kind !== 'managed-boundary') {
      invalid();
      continue;
    }
    const anchor = statement.lifetime.anchor;
    const target = statement.scope.resources[0];
    if (
      statement.author.kind !== 'human' ||
      statement.authority.kind !== 'human' ||
      statement.author.id !== statement.authority.userId ||
      anchor.owner.kind !== 'workspace' ||
      anchor.kind !== 'workspace' ||
      anchor.id !== anchor.owner.workspaceId ||
      statement.lifetime.notAfter !== undefined ||
      statement.lifetime.uses !== undefined ||
      statement.scope.resources.length !== 1 ||
      target?.kind !== 'container' ||
      target.container.kind !== 'thread' ||
      target.container.owner.kind !== 'workspace' ||
      target.container.owner.workspaceId !== anchor.id
    ) {
      invalid();
      continue;
    }
    const key = JSON.stringify(target.container);
    if (statement.kind === 'managed-boundary') {
      if (statement.state === 'active') {
        if (boundaries.has(key)) invalid();
        boundaries.add(key);
      }
    } else {
      if (
        !['ordinary', 'agent-process'].includes(statement.grant.kind) ||
        (statement.state === 'active' && !['allow', 'prohibit'].includes(statement.effect)) ||
        statement.scope.subjects.length !== 1 ||
        statement.scope.subjects[0]?.kind !== 'human'
      )
        invalid();
      else if (
        statement.scope.actions.some((action) => !ProductOperationSchema.safeParse(action).success)
      )
        invalid(true);
      if (statement.state === 'active') permissions.push(key);
    }
  }
  for (const key of permissions)
    if (!boundaries.has(key))
      ctx.addIssue({
        code: 'custom',
        path: ['statements'],
        message: 'An active permission requires its managed boundary.',
      });
});

/** Identifies the catalog check among the issues of a Workspace document or configuration. */
export function isUnavailableWorkspaceOperation(issue: z.ZodError['issues'][number]): boolean {
  return issue.code === 'custom' && issue.params?.unavailableWorkspaceOperation === true;
}

/** Validates the activated Workspace subset without introducing another authored grammar. */
export function parseWorkspacePolicyDocument(
  workspaceId: string,
  value: unknown
): PolicyDocumentV1 {
  const document = checkWorkspacePolicyDocument(workspaceId, value);
  if (document instanceof Error) throw document;
  return document;
}

/** Returns an explicit rejection for invalid input. Unexpected validator failures propagate. */
export function checkWorkspacePolicyDocument(
  workspaceId: string,
  value: unknown
): PolicyDocumentV1 | Error {
  const parsed = WorkspacePolicyDocumentSchema.safeParse(value);
  if (!parsed.success) return parsed.error;
  const document = parsed.data;
  for (const statement of document.statements) {
    const anchor = statement.lifetime.anchor;
    if (anchor.owner.kind !== 'workspace' || anchor.owner.workspaceId !== workspaceId)
      return new Error('Workspace Policy belongs to a different owner.');
  }
  return document;
}

/** Projects the exact permission recipient for native membership and portable binding checks. */
export function workspacePolicyRecipient(
  statement: PolicyDocumentV1['statements'][number]
): WorkspacePolicySubject | null {
  if (statement.kind !== 'permission') return null;
  const principal = statement.scope.subjects[0];
  if (principal?.kind !== 'human')
    throw new Error('Workspace Policy recipient must be human-rooted.');
  if (statement.grant.kind === 'ordinary') return { kind: 'user', userId: principal.id };
  if (statement.grant.kind === 'agent-process')
    return { kind: 'agent', userId: principal.id, agentId: statement.grant.agentId };
  throw new Error('Unsupported Workspace Policy grant.');
}
