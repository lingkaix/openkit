import type { CoreDb } from './db.js';

/** All run termination paths permanently revoke the ordinary Token owner, without a new table. */
export function revokeRunBoundAccessTokensInDb(db: CoreDb, attemptId: string): void {
  const now = new Date().toISOString();
  db.sqlite
    .prepare(`UPDATE openkit_access_tokens SET status='revoked', revoked_at=COALESCE(revoked_at,?)
    WHERE run_subject_json IS NOT NULL AND json_extract(run_subject_json,'$.attemptId')=? AND status IN ('active','rotated')`)
    .run(now, attemptId);
}
