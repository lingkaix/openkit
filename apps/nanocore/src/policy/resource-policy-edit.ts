import {
  parseWorkspacePolicyDocument,
  WorkspacePolicyResourceSchema,
} from '@openkit/config-schema/workspace-resource-policy';
import {
  PolicyDigestV1Schema,
  type PolicyDocumentV1,
  WorkspaceResourcePolicyDocumentV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { type StoragePolicyActor, StoragePolicyActorSchema } from './policy-storage.js';

/** The native Worker reads the same captured terms, without loading the App operation registry. */
const CapturedChange = z.strictObject({
  resource: WorkspacePolicyResourceSchema,
  replacement: WorkspaceResourcePolicyDocumentV1Schema.nullable(),
  expectedRevision: PolicyDigestV1Schema,
});

/** Prepare once from the immutable request, not a new timestamp on each apply attempt. */
export function resourcePolicyDocument(
  workspaceId: string,
  current: PolicyDocumentV1,
  change: z.infer<typeof CapturedChange>,
  responsibleUserId: string,
  authoredAt: string
): PolicyDocumentV1 {
  const statements = current.statements.filter(
    (statement) =>
      !statement.scope.resources.some(
        (resource) =>
          resource.kind === 'container' &&
          resource.container.kind === 'thread' &&
          resource.container.id === change.resource.id
      )
  );
  for (const statement of change.replacement?.statements ?? []) {
    const [target] = statement.scope.resources;
    if (
      statement.scope.resources.length !== 1 ||
      target?.kind !== 'container' ||
      target.container.kind !== 'thread' ||
      target.container.id !== change.resource.id
    )
      refuse();
    statements.push({
      ...statement,
      author: { kind: 'human', id: responsibleUserId },
      authority: { kind: 'human', userId: responsibleUserId },
      authoredAt,
    });
  }
  const groups = new Map((current.groups ?? []).map((group) => [group.id, group]));
  for (const group of change.replacement?.groups ?? []) {
    if (!groups.has(group.id)) groups.set(group.id, group);
  }
  return parseWorkspacePolicyDocument(workspaceId, {
    schemaVersion: 1,
    ...(current.groups || change.replacement?.groups ? { groups: [...groups.values()] } : {}),
    statements,
  });
}

function refuse(): never {
  throw new StorageOperationRefusalError('forbidden', {
    owner: 'Policy',
    check: 'workspace-policy-approval-binding',
    stage: 'authorize',
  });
}

/** An arbitrary resolved approval or another credential of the same person is not this grant. */
export function verifyResourcePolicyGrantInTx(
  tx: StorageReadTx,
  workspaceId: string,
  base: PolicyDocumentV1,
  proposed: PolicyDocumentV1,
  input: {
    approvalRequestId?: string | undefined;
    humanConfirmation?: string | undefined;
    expectedHeadRevisionId: string;
    reviewContextDigest?: string | undefined;
    decidingActor?: StoragePolicyActor | undefined;
    threadId?: string | undefined;
  },
  writtenRevisionId?: string
): void {
  if (
    !input.approvalRequestId ||
    !input.decidingActor ||
    input.humanConfirmation !== 'APPLY WORKSPACE RESOURCE POLICY'
  )
    refuse();
  const row = tx.get<{
    thread_id: string;
    responsible_user_id: string;
    created_at: string;
    governed_intent_json: string;
    deciding_actor_context_json: string;
  }>(
    `SELECT thread_id, responsible_user_id, created_at, governed_intent_json, deciding_actor_context_json
      FROM pending_requests WHERE request_id = ? AND workspace_id = ? AND kind = 'approval'
      AND server_id IS NULL AND state = 'resolved' AND resolution = 'granted'
      AND deciding_actor_kind = 'user' AND deciding_actor_id = ? AND claim = 'claimed' AND disposition IS NULL`,
    input.approvalRequestId,
    workspaceId,
    input.decidingActor.userId
  );
  if (!row || (input.threadId && input.threadId !== row.thread_id)) refuse();
  const used = tx.get(
    `SELECT 1 FROM policy_revisions WHERE scope_kind = 'workspace' AND scope_id = ? AND approval_request_id = ? AND revision_id <> ?`,
    workspaceId,
    input.approvalRequestId,
    writtenRevisionId ?? ''
  );
  if (used) refuse();
  let captured: unknown;
  let credential: unknown;
  try {
    captured = JSON.parse(row.governed_intent_json);
    credential = JSON.parse(row.deciding_actor_context_json);
  } catch {
    refuse();
  }
  const intent = z
    .object({
      operation: z.literal('workspace.resource-access-change'),
      change: CapturedChange,
      reviewContextDigest: PolicyDigestV1Schema,
    })
    .safeParse(captured);
  const actor = StoragePolicyActorSchema.strip().safeParse(credential);
  if (
    !intent.success ||
    !actor.success ||
    policyDigest(actor.data) !== policyDigest(input.decidingActor) ||
    intent.data.change.expectedRevision !== input.expectedHeadRevisionId ||
    intent.data.reviewContextDigest !== input.reviewContextDigest
  )
    refuse();
  const expected = resourcePolicyDocument(
    workspaceId,
    base,
    intent.data.change,
    row.responsible_user_id,
    row.created_at
  );
  if (policyDigest(expected) !== policyDigest(proposed)) refuse();
}
