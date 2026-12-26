import { isTargetIssuedEffectAuthority } from '../workspace/workspace-import-authority.js';
import type { VaultGrantRecord } from './vault-grants.js';

/** One use of a grant: how the credential travels, and to whom. */
export interface GrantUse {
  readonly injectionPath: VaultGrantRecord['allowedInjectionPaths'][number];
  readonly agentId: string;
  readonly launchId: string;
  /** Null when the credential goes to a Worker and no single operation of Core uses it. */
  readonly capabilityId: string | null;
}

/** Whether this grant gives a credential to this use now. Whose credential it is stays with the caller. */
export function allowsGrantUse(grant: VaultGrantRecord, use: GrantUse): boolean {
  const isNamedOr = (target: string | null, value: string | null) =>
    target === null || target === value;
  return (
    grant.issuance === 'target' &&
    isTargetIssuedEffectAuthority(grant.grantId) &&
    (grant.approvalId === null ||
      (isTargetIssuedEffectAuthority(grant.approvalId) && grant.policyDecisionId !== null)) &&
    grant.status === 'active' &&
    // A time in another form is not one that OpenKit wrote.
    (grant.expiresAt === null ||
      (grant.expiresAt === canonicalTime(grant.expiresAt) &&
        Date.parse(grant.expiresAt) > Date.now())) &&
    grant.allowedInjectionPaths.includes(use.injectionPath) &&
    isNamedOr(grant.targetAgentId, use.agentId) &&
    isNamedOr(grant.targetLaunchId, use.launchId) &&
    isNamedOr(grant.targetCapabilityId, use.capabilityId)
  );
}

function canonicalTime(time: string): string | null {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
