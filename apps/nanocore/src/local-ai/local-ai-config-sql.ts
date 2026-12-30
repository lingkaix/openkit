import {
  type ConfigEntityKey,
  type LocalAiBackendConfigV1,
  LocalAiBackendConfigV1Schema,
  type LocalBackendId,
} from '@openkit/config-schema';
import type { ConfigReadSet } from '@openkit/config-schema/config-identity';
import type { ActorRef } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { localAiKindDescriptor } from '../config/config-kind-descriptors.js';
import type {
  ConfigPolicyAuthorizer,
  ConfigSqlHandle,
  ConfigStoredRevision,
} from '../config/config-spine-contract.js';
import { publishConfigRevisionInTx, readConfigHeadInTx } from '../config/config-spine-sql.js';
import { OperationError } from '../operation-error-core.js';

/**
 * Reads desired Local AI backend eligibility from C SQLite (`local-ai/<backend>`), replacing
 * `server/files/local-ai/state.json` (S2 §4.7). Desired eligibility is not a claim that binaries
 * or model weights are installed or running.
 */
export function readLocalAiBackendConfigInTx(
  tx: ConfigSqlHandle,
  backendId: LocalBackendId
): ConfigStoredRevision<LocalAiBackendConfigV1> | null {
  const key: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'local-ai',
    instanceId: backendId,
  };
  const head = readConfigHeadInTx(tx, localAiKindDescriptor, key);
  if (!head || head.removed) return null;
  return head;
}

/**
 * Updates Local AI backend configuration in C SQLite through the `config` publication spine.
 * Changing an accepted model or terms digest requires explicit `explicitConsentConfirmed: true` —
 * imported text alone cannot silently assert license acceptance (S2 §4.7).
 */
export function updateLocalAiBackendConfigInTx(
  tx: ConfigSqlHandle,
  args: {
    readonly backendId: LocalBackendId;
    readonly expectedReadSet: ConfigReadSet;
    readonly candidate: LocalAiBackendConfigV1;
    readonly explicitConsentConfirmed: boolean;
    readonly proposer: ActorRef;
    readonly reason: string;
    readonly decisionId: string;
    readonly auditEventId: string;
    readonly publishedAt: string;
    readonly targetGeneration: string;
    readonly requestKey: string;
    readonly authorizer: ConfigPolicyAuthorizer;
  }
): { readonly revision: ConfigStoredRevision<LocalAiBackendConfigV1>; readonly replayed: boolean } {
  const validated = LocalAiBackendConfigV1Schema.parse(args.candidate);
  if (validated.backendId !== args.backendId) {
    throw new OperationError('invalid_request', 'Local AI candidate backendId mismatch.', 400);
  }
  const key: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'local-ai',
    instanceId: args.backendId,
  };
  const current = readConfigHeadInTx(tx, localAiKindDescriptor, key);
  const prevAcceptance = current?.document?.licenseAcceptance ?? null;
  const termsOrModelChanged =
    !prevAcceptance ||
    prevAcceptance.modelId !== validated.licenseAcceptance.modelId ||
    prevAcceptance.termsDigest !== validated.licenseAcceptance.termsDigest;

  if (termsOrModelChanged && !args.explicitConsentConfirmed) {
    throw new OperationError(
      'license_consent_required',
      `Changing Local AI model or license terms for "${args.backendId}" requires explicit license consent confirmation; text alone cannot assert acceptance.`,
      409
    );
  }

  const auth = args.authorizer({
    actor: args.proposer,
    action: current ? 'replace' : 'create',
    key,
    widening: validated.enabled && !current?.document?.enabled,
  });
  if (!auth.allowed) {
    throw new OperationError(
      'forbidden',
      auth.reason ?? 'Not authorized to update Local AI backend.',
      403
    );
  }

  return publishConfigRevisionInTx(tx, localAiKindDescriptor, {
    key,
    document: validated,
    expectedReadSet: args.expectedReadSet,
    resolvedDependencies: [],
    proposer: args.proposer,
    reason: args.reason,
    recordDecision: () => ({ decisionId: args.decisionId, auditEventId: args.auditEventId }),
    publishedAt: args.publishedAt,
    targetGeneration: args.targetGeneration,
    requestKey: args.requestKey,
    inputHash: policyDigest([
      'openkit.local-ai.update.v1',
      args.backendId,
      args.expectedReadSet,
      validated,
    ]),
  });
}
