import { revokeOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { CoreDb } from './vault-homes.js';
import { type VaultOrigin, vaultOrigin, vaultRows } from './vault-homes.js';
import {
  decodeVaultCredentialWriterJson,
  getVaultGrant,
  getVaultReference,
} from './vault-native-codecs.js';

type Derived = VaultOrigin & { grantId: string };
const liveTokens = `FROM openkit_access_tokens t JOIN vault_injection_plans p
  ON p.plan_id=json_extract(t.run_subject_json,'$.planId')
  AND p.grant_id=json_extract(t.run_subject_json,'$.grantId')
  WHERE t.run_subject_json IS NOT NULL AND t.revoked_at IS NULL`;

export function revokeGrantTokens(db: CoreDb, target: Derived | { workspaceId: string }) {
  const [predicate, values] =
    'workspaceId' in target
      ? (["p.grant_scope='workspace' AND p.grant_owner_id=?", [target.workspaceId]] as const)
      : ([
          'p.grant_id=? AND p.grant_scope=? AND p.grant_owner_id=? AND p.grant_generation=?',
          [target.grantId, target.scope, target.id, target.generation],
        ] as const);
  const tokens = db.sqlite
    .prepare(`SELECT t.token_id ${liveTokens} AND ${predicate}`)
    .pluck()
    .all(...values) as string[];
  for (const id of tokens) revokeOpenKitAccessTokenRecord(db, id);
}

function receiptOrigin(db: CoreDb, receiptId: string) {
  return db.sqlite
    .prepare(`SELECT grant_id AS grantId,grant_scope AS scope,grant_owner_id AS id,
    grant_generation AS generation FROM vault_injection_receipts WHERE receipt_id=?`)
    .get(receiptId) as Derived | undefined;
}

export function holdsGrant(db: CoreDb, holder: string, grantId: string, origin: VaultOrigin) {
  const row = receiptOrigin(db, holder);
  return (
    row?.grantId === grantId &&
    row.scope === origin.scope &&
    row.id === origin.id &&
    row.generation === origin.generation
  );
}

/** Each branch starts at remaining work, not at all historical plans. A holder
 * may still need a fence after its plan and receipt have both been revoked. */
export function repairVaultSupply(
  db: CoreDb,
  cascade: (core: CoreDb, grantId: string) => void,
  excludedWorkspaceIds?: readonly string[]
) {
  const open = db.sqlite
    .prepare(`
    SELECT grant_id AS grantId,grant_scope AS scope,grant_owner_id AS id,grant_generation AS generation
    FROM vault_injection_plans WHERE status='active'
    UNION SELECT grant_id,grant_scope,grant_owner_id,grant_generation
    FROM vault_injection_receipts WHERE revocation_status='active'
    UNION SELECT p.grant_id,p.grant_scope,p.grant_owner_id,p.grant_generation ${liveTokens}`)
    .all() as Derived[];
  const unavailableWorkspaceIds: string[] = [];
  vaultRows(db, {
    kind: 'repair-writers',
    unavailableWorkspaceIds,
    ...(excludedWorkspaceIds?.length ? { excludedWorkspaceIds } : {}),
    withinExclusions: (writerRows) => {
      for (const row of writerRows) {
        const writer = decodeVaultCredentialWriterJson(row.writer as string);
        if (writer.mode !== 'gateway' || writer.state === 'fenced') continue;
        const origin = receiptOrigin(db, writer.holder);
        if (origin) open.push(origin);
      }
      const repaired = new Set<string>();
      for (const row of open) {
        if (repaired.has(row.grantId)) continue;
        let revoked = false;
        try {
          const grant = getVaultGrant(db, row.grantId);
          if (!grant || grant.issuance !== 'target') continue;
          const current = vaultOrigin(db, grant);
          if (
            current.scope !== row.scope ||
            current.id !== row.id ||
            current.generation !== row.generation
          )
            continue;
          const reference = getVaultReference(db, grant.vaultReferenceId);
          revoked = grant.status === 'revoked' || reference?.status === 'revoked';
        } catch {
          // An unavailable or replaced owner is neither a proof of permission nor of removal.
          continue;
        }
        if (revoked) {
          cascade(db, row.grantId);
          repaired.add(row.grantId);
        }
      }
    },
  });
  return unavailableWorkspaceIds;
}

/** Deletion seals evidence for every retired generation. It cannot attest that guest bytes were removed. */
export function sealWorkspaceVault(db: CoreDb, workspaceId: string) {
  revokeGrantTokens(db, { workspaceId });
  db.sqlite
    .prepare(
      "UPDATE vault_injection_plans SET status='revoked' WHERE grant_scope='workspace' AND grant_owner_id=? AND status='active'"
    )
    .run(workspaceId);
  db.sqlite
    .prepare(
      "UPDATE vault_injection_receipts SET revocation_status='stale-session' WHERE grant_scope='workspace' AND grant_owner_id=? AND revocation_status='active'"
    )
    .run(workspaceId);
}
