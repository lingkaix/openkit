import { isTargetIssuedEffectAuthority } from '../workspace/workspace-import-authority.js';
import type {
  VaultGrantRecord,
  VaultReferenceRecord,
  VaultSession,
} from './vault-native-codecs.js';

export function canonicalIsoOrNull(value: string | null | undefined): string | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? value : null;
}

export function liveExpiry(expiresAt: string | null | undefined, now: number) {
  return (
    Number.isFinite(now) &&
    (expiresAt == null || (!!canonicalIsoOrNull(expiresAt) && Date.parse(expiresAt) > now))
  );
}

/** An imported decision, ended grant or expired term authorizes no delivery, even on an open transport. */
export function grantUseRefusal(grant: VaultGrantRecord, now: number) {
  if (
    grant.replacement ||
    grant.issuance !== 'target' ||
    !isTargetIssuedEffectAuthority(grant.grantId) ||
    (grant.approvalId !== null &&
      (!isTargetIssuedEffectAuthority(grant.approvalId) || grant.policyDecisionId === null)) ||
    grant.status !== 'active' ||
    grant.endedAt != null
  )
    return 'grant_inactive_or_missing';
  return liveExpiry(grant.expiresAt, now) ? null : 'grant_expired';
}

export function referenceRefusal(reference: VaultReferenceRecord, now: number) {
  if (reference.status !== 'active' || reference.endedAt != null) return 'reference-revoked';
  return liveExpiry(reference.expiresAt, now) ? null : 'reference-expired';
}

export function earliestIso(values: readonly (string | null | undefined)[]): string | null {
  let earliestMs: number | undefined;
  for (const value of values) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) continue;
    earliestMs = earliestMs === undefined ? ms : Math.min(earliestMs, ms);
  }
  return earliestMs === undefined ? null : new Date(earliestMs).toISOString();
}

/** Optional fields cannot shorten a login or extend a required field's deadline. */
export function sessionExpiry(session: VaultSession | null) {
  if (!session?.login) return session?.expiresAt ?? null;
  return earliestIso([
    session.expiresAt,
    ...session.login.fields.map((field) => (field.required ? field.expiresAt : null)),
  ]);
}

/** A session refusal is only disclosable after checking the viewer and the exact use. */
export function materialRefusal(
  item: {
    reference: VaultReferenceRecord;
    materialVersion: number | null;
    session: VaultSession | null;
  },
  now: number
) {
  const authority = referenceRefusal(item.reference, now);
  if (authority) return authority;
  if (item.materialVersion !== item.reference.currentVersion) return 'backend-unavailable';
  if (item.session?.invalidatedAt || !liveExpiry(sessionExpiry(item.session), now))
    return 'login-required';
  return null;
}

/** One use of a grant: how the credential travels, and to whom. */
export interface GrantUse {
  readonly nowMs?: number | undefined;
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
    !grantUseRefusal(grant, use.nowMs ?? Date.now()) &&
    grant.allowedInjectionPaths.includes(use.injectionPath) &&
    isNamedOr(grant.targetAgentId, use.agentId) &&
    isNamedOr(grant.targetLaunchId, use.launchId) &&
    isNamedOr(grant.targetCapabilityId, use.capabilityId)
  );
}
