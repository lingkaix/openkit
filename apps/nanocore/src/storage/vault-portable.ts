import { chmodSync, statSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { openWorkspaceGenerationSqliteForWorker } from './db.js';

/** Scrub deleted payloads and free pages too: the portable artifact contains SQLite bytes. */
export function redactVaultBackup(path: string) {
  const mode = statSync(path).mode & 0o777;
  chmodSync(path, 0o600);
  try {
    const sqlite = openWorkspaceGenerationSqliteForWorker(path, { readonly: false });
    try {
      sqlite.pragma('secure_delete=ON');
      sqlite.transaction(() => makeVaultHistoryInert(sqlite))();
      sqlite.exec('VACUUM');
      sqlite.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      sqlite.close();
    }
  } finally {
    chmodSync(path, mode);
  }
}

/** Only for a private bundle copy or a private W1 candidate. Never edits the source owner. */
export function makeVaultHistoryInert(sqlite: Database.Database): void {
  sqlite
    .prepare(`UPDATE vault_references SET backend_locator=NULL, current_version=0,
    status='unbound', login_provider=NULL, login_account_id=NULL, login_quarantined=NULL,
    login_observations_json=NULL, credential_writer_json=NULL`)
    .run();
  sqlite
    .prepare(`UPDATE vault_grants SET issuance='imported-history', status='revoked',
    reference_scope=NULL, reference_owner_id=NULL, reference_generation=NULL,
    subject_summary=NULL, target_agent_id=NULL, target_agent_session_id=NULL,
    target_capability_id=NULL, policy_decision_id=NULL, approval_id=NULL`)
    .run();
}
