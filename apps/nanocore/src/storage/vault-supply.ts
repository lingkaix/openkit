import {
  listOpenKitAccessTokenRecords,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import { ControlProductPreconditionError } from './control-store-product-records.js';
import type { CoreDb } from './db.js';
import { type VaultOrigin, vaultOrigin } from './vault-homes.js';
import { getVaultGrant, getVaultReference, type VaultGrantRecord } from './vault-native-codecs.js';

type Supply = VaultOrigin & { version: number };
type Plan = Supply & { grantId: string; status: string };

/** A plan proves lineage only. Every new effect reads authority in the current owner. */
export function proveVaultSupply(db: CoreDb, grant: VaultGrantRecord): Supply {
  const reference = getVaultReference(db, grant.vaultReferenceId);
  if (
    grant.issuance !== 'target' ||
    grant.status !== 'active' ||
    !reference ||
    reference.status !== 'active' ||
    reference.login?.quarantined ||
    !Number.isSafeInteger(reference.currentVersion) ||
    reference.currentVersion < 1 ||
    (grant.expiresAt !== null && !(Date.parse(grant.expiresAt) > Date.now()))
  )
    throw new ControlProductPreconditionError();
  return { ...vaultOrigin(db, grant), version: reference.currentVersion };
}

function planSupply(db: CoreDb, planId: string): Plan | undefined {
  return db.sqlite
    .prepare(`SELECT grant_id AS grantId, grant_scope AS scope, grant_owner_id AS id,
    grant_generation AS generation, material_version AS version, status
    FROM vault_injection_plans WHERE plan_id=?`)
    .get(planId) as Plan | undefined;
}

function sameOrigin(a: VaultOrigin, b: VaultOrigin) {
  return a.scope === b.scope && a.id === b.id && a.generation === b.generation;
}

export function livePlanOrigin(
  db: CoreDb,
  planId: string,
  grantId: string,
  active = true,
  currentVersion?: number
): Plan {
  const plan = planSupply(db, planId);
  if (!plan || plan.grantId !== grantId) throw new ControlProductPreconditionError();
  if (active) {
    const grant = getVaultGrant(db, grantId);
    if (!grant || plan.status !== 'active') throw new ControlProductPreconditionError();
    const origin = proveVaultSupply(db, grant);
    if (!sameOrigin(plan, origin) || (currentVersion ?? plan.version) !== origin.version)
      throw new ControlProductPreconditionError();
  }
  return plan;
}

export function revokeGrantTokens(db: CoreDb, grantId: string, origin: VaultOrigin): void {
  for (const token of listOpenKitAccessTokenRecords(db)) {
    if (token.revokedAt || token.runSubject?.grantId !== grantId) continue;
    const plan = planSupply(db, token.runSubject.planId);
    if (plan && plan.grantId === grantId && sameOrigin(plan, origin))
      revokeOpenKitAccessTokenRecord(db, token.tokenId);
  }
}

/** Include revoked plans and every receipt, even when only a writer still needs fencing. */
export function repairVaultSupply(
  db: CoreDb,
  cascade: (core: CoreDb, grantId: string) => void
): void {
  const derived = db.sqlite
    .prepare(`SELECT grant_id AS grantId,grant_scope AS scope,grant_owner_id AS id,grant_generation AS generation FROM vault_injection_plans
  UNION SELECT grant_id,grant_scope,grant_owner_id,grant_generation FROM vault_injection_receipts`)
    .all() as (VaultOrigin & { grantId: string })[];
  for (const row of derived) {
    let revoked = false;
    try {
      const grant = getVaultGrant(db, row.grantId);
      if (!grant || grant.issuance !== 'target' || !sameOrigin(row, vaultOrigin(db, grant)))
        continue;
      const reference = getVaultReference(db, grant.vaultReferenceId);
      revoked = grant.status === 'revoked' || reference?.status === 'revoked';
    } catch {
      // Unavailable owners cannot prove either authority or the end of an exposure.
      continue;
    }
    if (revoked) cascade(db, row.grantId);
  }
}
