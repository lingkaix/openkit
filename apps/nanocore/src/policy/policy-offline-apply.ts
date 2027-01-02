import type { PolicyDocumentV1 } from '@openkit/protocol';
import {
  type ConfigurationRevisionService,
  createConfigurationRevisionRegistry,
  createConfigurationRevisionService,
  type OfflineApplyConfirmation,
  type RevisionPublishResult,
  type RevisionScope,
} from '../config/configuration-revisions.js';
import { type PolicyPublishInput, policyRevisionKind } from './policy-revision-kind.js';

/** Input for offline break-glass Policy publication while Core is stopped. */
export interface OfflinePolicyApplyInput {
  readonly dataRoot: string;
  readonly scope: RevisionScope;
  readonly requestId: string;
  readonly expectedHeadRevisionId: string;
  readonly proposed: PolicyDocumentV1 | string;
  readonly rationale: string;
  readonly actor: PolicyPublishInput['actor'];
  readonly decidingActor?: PolicyPublishInput['decidingActor'] | undefined;
  readonly reviewContextDigest: string;
  readonly approvalRequestId?: string | undefined;
  readonly humanConfirmation?: string | undefined;
  readonly rollbackSourceRevisionId?: string | undefined;
  readonly confirmation: OfflineApplyConfirmation;
}

const defaultOfflineRevisionService: ConfigurationRevisionService =
  createConfigurationRevisionService(createConfigurationRevisionRegistry([policyRevisionKind]));

/**
 * Executes an audited, validated offline break-glass Policy publication while Core is stopped.
 * Reuses the single Configuration revision owner's exclusive Data Root lock, full validation,
 * eligible administrator checks (A-POL-60/61), required Workspace human decisions (A-POL-33),
 * non-lockout check, evidence, receipt, and final `beforeCommit` check.
 */
export async function applyPolicyOffline(
  input: OfflinePolicyApplyInput,
  service: ConfigurationRevisionService = defaultOfflineRevisionService
): Promise<RevisionPublishResult> {
  const publishInput: PolicyPublishInput = {
    requestId: input.requestId,
    expectedHeadRevisionId: input.expectedHeadRevisionId,
    proposed: input.proposed,
    rationale: input.rationale,
    proposer: { kind: 'human', id: input.actor.userId },
    actor: input.actor,
    ...(input.decidingActor ? { decidingActor: input.decidingActor } : {}),
    // Only Configuration can establish local mode, after taking the exclusive lock.
    serverMode: true,
    reviewContextDigest: input.reviewContextDigest,
    ...(input.approvalRequestId ? { approvalRequestId: input.approvalRequestId } : {}),
    ...(input.humanConfirmation ? { humanConfirmation: input.humanConfirmation } : {}),
    ...(input.rollbackSourceRevisionId
      ? { rollbackSourceRevisionId: input.rollbackSourceRevisionId }
      : {}),
    offlineReason: input.confirmation.reason,
  };
  return service.offlineApply(
    input.dataRoot,
    'policy',
    input.scope,
    publishInput,
    input.confirmation
  );
}
