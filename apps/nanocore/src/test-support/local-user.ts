import { getLocalUserId } from '../auth/identity.js';
import type { CoreDb } from '../storage/db.js';
import { ensureUserLayout } from '../storage/fs-layout.js';

/** Explicit canonical identity for fixtures that assert exact local-owner bytes. */
export const FIXTURE_LOCAL_USER_ID = 'usr_00000000-0000-7000-8000-000000000001';

/** Seeds a verified, inviteable fixture User without granting Workspace membership. */
export function seedVerifiedTestUser(coreDb: CoreDb, id: string, email: string): void {
  const now = new Date().toISOString();
  coreDb.sqlite
    .prepare(`INSERT INTO users
    (id, kind, display_name, email, email_verified, created_at, updated_at, status)
    VALUES (?, 'human', 'Invited fixture', ?, 1, ?, ?, 'active')`)
    .run(id, email, now, now);
  ensureUserLayout(coreDb.dataRoot, id);
}

/** Seeds fixture authority explicitly, then exercises the production recorded-User reader. */
export function ensureLocalUser(coreDb: CoreDb): string {
  const existing = coreDb.sqlite.prepare("SELECT id FROM users WHERE kind = 'local'").all();
  if (existing.length === 0) {
    const now = new Date().toISOString();
    coreDb.sqlite
      .prepare(`INSERT INTO users
      (id, kind, display_name, email, email_verified, created_at, updated_at, status)
      VALUES (?, 'local', 'Local fixture', ?, 0, ?, ?, 'active')`)
      .run(FIXTURE_LOCAL_USER_ID, ['fixture-local', 'example.invalid'].join('@'), now, now);
  }
  const id = getLocalUserId(coreDb);
  coreDb.canInitializeLocalUser = false;
  ensureUserLayout(coreDb.dataRoot, id);
  return id;
}
