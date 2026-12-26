import type Database from 'better-sqlite3';
import { oldSecretFiles } from '../../test-support/legacy-vault.js';
import type { VaultEntryMetadata } from '../../vault/vault-backend.js';

/** The previous journal recorded the location of a separately encrypted value. */
export function oldSecret(
  db: Database.Database,
  dataRoot: string,
  key: Buffer,
  metadata: VaultEntryMetadata,
  options: NonNullable<Parameters<typeof oldSecretFiles>[3]> & { priorJournal?: boolean } = {}
) {
  const files = oldSecretFiles(dataRoot, key, metadata, options);
  const {
    input: { referenceId },
    version,
    createdAt,
  } = files;
  const login = metadata.ownerScope === 'user';
  const owner = metadata.workspaceId ? `workspace/${metadata.workspaceId}` : 'server';
  const locator = login ? null : `encrypted-file://${owner}/vault/${referenceId}`;
  const purpose = login
    ? 'codex-auth-json'
    : metadata.providerSubscriptionAccount
      ? 'provider-subscription-oauth'
      : metadata.ownerScope === 'workspace'
        ? 'github-token'
        : 'api-key';
  db.prepare(`INSERT INTO vault_references(reference_id, display_name, secret_kind, ${options.priorJournal ? 'backend_kind,' : ''} backend_locator, status, current_version, created_at,updated_at,login_provider,login_account_id,login_quarantined)
 VALUES (?,?,?,${options.priorJournal ? "'encrypted-file'," : ''}?,?,?,?,?,?,?,?)`).run(
    referenceId,
    metadata.providerSubscriptionAccount ? 'Provider subscription credential' : 'Example',
    purpose,
    locator,
    options.withdrawn ? 'revoked' : 'active',
    version,
    createdAt,
    createdAt,
    login ? 'codex' : null,
    login ? 'old-account' : null,
    login ? 0 : null
  );
  return files;
}
