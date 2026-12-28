import type { ValidatedPolicyEdit } from '@openkit/app-api-schemas';
import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { computeReviewContextDigest, type RevisionScope } from '../config/index.js';
import type { StorageReadContext } from '../storage/core-write-operation-table.js';
import { readRevisionGenerationContextInTx } from '../storage/installation-audit.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { readPolicyHeadIdInTx, readPolicyRevisionInTx } from './policy-revision-sql.js';

export type ProposalRef = Readonly<{
  historyWorkspaceId: string;
  artifactId: string;
  artifactVersion: 1;
  contentDigest: string;
}>;

export type ProposalOrigin = Readonly<{
  historyWorkspaceId: string;
  responsibleUserId: string;
  threadId: string;
  turnId: string;
  referenceItemId: string;
  requestId: string;
}> &
  (
    | {
        readonly kind: 'direct';
        readonly proposer: { readonly kind: 'human'; readonly id: string };
      }
    | {
        readonly kind: 'tool';
        readonly proposer: { readonly kind: 'agent'; readonly id: string };
        readonly initiatingItemId: string;
        readonly callId: string;
        readonly toolItemId: string;
        readonly tool: 'administration.configuration.propose';
        readonly stepOrdinal: number;
      }
  );

type PolicyProposal = Readonly<{
  origin: ProposalOrigin;
  scope: RevisionScope;
  expectedHeadRevisionId: string;
  edit: ValidatedPolicyEdit;
  originalEdit: ValidatedPolicyEdit;
}>;

export type AcceptedPolicyProposal = PolicyProposal & { readonly originalReviewHash: string };
export type ReadAcceptedPolicyProposalInTx = (
  ctx: StorageReadContext,
  ref: ProposalRef
) => AcceptedPolicyProposal;

/** The affected set includes removals, disclosure selectors and the original History home. */
export function extractReferencedWorkspaceIds(
  scope: RevisionScope,
  document: PolicyDocumentV1,
  extras?: readonly string[]
): readonly string[] {
  const ids = new Set<string>(extras ?? []);
  if (scope.kind === 'workspace') ids.add(scope.workspaceId);
  for (const statement of document.statements) {
    if (statement.lifetime.anchor.owner.kind === 'workspace')
      ids.add(statement.lifetime.anchor.owner.workspaceId);
    const scopes =
      statement.kind === 'binding'
        ? [statement.scope, statement.inputDisclosure]
        : [statement.scope];
    for (const s of scopes) {
      for (const sub of s.subjects) if (sub.kind === 'process') ids.add(sub.workspaceId);
      for (const res of s.resources) {
        if (res.kind === 'container') {
          if (res.container.owner.kind === 'workspace') ids.add(res.container.owner.workspaceId);
        } else ids.add(res.workspaceId);
      }
    }
    if (statement.kind === 'delegation') ids.add(statement.source.workspaceId);
  }
  return [...ids].sort();
}

export function canonicalPolicyReviewInput(
  scope: RevisionScope,
  expectedHeadRevisionId: string,
  edit: ValidatedPolicyEdit,
  proposer: unknown
) {
  return {
    scope,
    expectedHeadRevisionId,
    proposed: edit.proposed,
    rationale: edit.rationale,
    proposer,
    rollbackSourceRevisionId: edit.rollbackSourceRevisionId ?? null,
  };
}

function refuse(check: string): never {
  throw new StorageOperationRefusalError('conflict', {
    owner: 'Policy',
    check,
    stage: 'authorize',
  });
}

/** History stores this binding once. Rechecking after the CAS still uses the reviewed predecessor. */
export function computePolicyProposalReviewInTx(
  ctx: StorageReadContext,
  proposal: PolicyProposal,
  reviewContextDigest: string,
  writtenRevisionId?: string
): string {
  const { scope, expectedHeadRevisionId, edit, origin } = proposal;
  const core = ctx.scope === 'core' ? ctx.tx : ctx.coreTx;
  if (!core) refuse('policy-proposal-core-view');
  const target = scope.kind === 'server' ? core : ctx.workspaceViews?.get(scope.workspaceId);
  if (
    !target ||
    readPolicyHeadIdInTx(target, scope) !== (writtenRevisionId ?? expectedHeadRevisionId)
  )
    refuse('policy-proposal-head');
  const base = readPolicyRevisionInTx(target, scope, expectedHeadRevisionId);
  if (!base) refuse('policy-proposal-base');
  const generation = readRevisionGenerationContextInTx(
    core,
    extractReferencedWorkspaceIds(scope, edit.proposed, [origin.historyWorkspaceId]),
    extractReferencedWorkspaceIds(scope, base.document)
  );
  for (const { workspaceId } of generation.workspaces) {
    if (!ctx.workspaceViews?.has(workspaceId)) refuse('policy-proposal-workspace-view');
  }
  const digest = computeReviewContextDigest({
    kind: 'policy',
    scope,
    expectedHeadRevisionId,
    canonicalInput: canonicalPolicyReviewInput(
      scope,
      expectedHeadRevisionId,
      edit,
      origin.proposer
    ),
    generationDigest: generation.generationDigest,
  });
  if (reviewContextDigest !== digest) refuse('policy-proposal-stale-review');
  return policyProposalReviewHash(origin, proposal.originalEdit, digest);
}

export function policyProposalReviewHash(
  origin: ProposalOrigin,
  originalEdit: ValidatedPolicyEdit,
  digest: string
): string {
  return policyDigest(['openkit.policy.proposal.v1', origin, originalEdit, digest]);
}
