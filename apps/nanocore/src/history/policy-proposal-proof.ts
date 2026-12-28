import {
  ConfigurationCandidateArtifactSchema,
  PolicyConfigurationProposalSchema,
} from '@openkit/app-api-schemas';
import {
  deriveEntityId,
  RequestIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { uuidv5 } from '../generative-kernel/uuid.js';
import type { ProposalOrigin } from '../policy/policy-proposal.js';

const policyTool = 'administration.configuration.propose';

/** Provider call IDs and arguments cannot allocate a new position on the same Turn. */
export function policyInvocationRequestId(
  historyWorkspaceId: string,
  turnId: string,
  stepOrdinal: number
): string {
  if (!Number.isSafeInteger(stepOrdinal) || stepOrdinal < 1) {
    throw new RangeError('History requires a positive Tool step ordinal.');
  }
  return uuidv5(
    `openkit:administration-invocation:v1:${WorkspaceIdSchema.parse(historyWorkspaceId)}:${TurnIdSchema.parse(turnId)}:${stepOrdinal}`
  );
}

/** Admission binds the original validated arguments, before Policy prepares the proposed document. */
export function policyInvocationInputHash(request: unknown): string {
  return policyDigest([
    'openkit.administration.invocation.v1',
    policyTool,
    PolicyConfigurationProposalSchema.parse(request),
  ]);
}

/** One command accepts at most one Artifact, even if the caller later changes the proposed edit. */
export function policyProposalCommand(
  origin: Pick<ProposalOrigin, 'kind' | 'historyWorkspaceId' | 'proposer' | 'requestId'>
) {
  const identity = [
    'openkit.history.policy-proposal.v1',
    origin.kind,
    WorkspaceIdSchema.parse(origin.historyWorkspaceId),
    origin.proposer,
    RequestIdSchema.parse(origin.requestId),
  ];
  return { artifactId: deriveEntityId('ar', identity), commandKey: policyDigest(identity) };
}

/** Keep the exact version-one candidate representation used by Configuration. */
export function policyCandidateContent(preview: unknown): string {
  const candidate = ConfigurationCandidateArtifactSchema.parse(preview);
  if (candidate.targetFamily !== 'policy') {
    throw new TypeError('History requires a Policy candidate.');
  }
  return JSON.stringify(candidate);
}
