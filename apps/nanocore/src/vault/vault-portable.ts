import type Database from 'better-sqlite3';
import { forgetCopiedHolders } from './vault-storage.js';
import { clearCopiedVaultValues } from './vault-value-rows.js';

/** Only for a private bundle copy or a private W1 candidate. Never edits the source owner. */
export function makeVaultHistoryInert(sqlite: Database.Database): void {
  clearCopiedVaultValues(sqlite);
  forgetCopiedHolders(sqlite);
  sqlite.exec(`UPDATE vault_references SET backend_locator=NULL, current_version=0,
    status=CASE WHEN status='revoked' OR ended_at IS NOT NULL THEN 'revoked' ELSE 'unbound' END,
    login_provider=NULL, login_account_id=NULL, login_quarantined=NULL,
    login_observations_json=NULL, credential_writer_json=NULL, creation_request_json=NULL;
    UPDATE vault_grants SET issuance='imported-history', status='revoked',
    reference_scope=NULL, reference_owner_id=NULL, reference_generation=NULL,
    subject_summary=NULL, target_agent_id=NULL, target_launch_id=NULL,
    replacement_program=NULL, replacement_release=NULL, replacement_connection=NULL,
    replacement_account=NULL, replacement_author=NULL,
    target_capability_id=NULL, policy_decision_id=NULL, approval_id=NULL, creation_request_json=NULL;`);
}
