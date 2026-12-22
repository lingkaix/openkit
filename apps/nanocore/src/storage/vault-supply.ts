import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { CoreDb } from './vault-homes.js';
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
    throw new ControlStoreWorkerError('precondition', 'not-committed');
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
  if (!plan || plan.grantId !== grantId)
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  if (active) {
    const grant = getVaultGrant(db, grantId);
    if (!grant || plan.status !== 'active')
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    const origin = proveVaultSupply(db, grant);
    if (!sameOrigin(plan, origin) || (currentVersion ?? plan.version) !== origin.version)
      throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  return plan;
}
