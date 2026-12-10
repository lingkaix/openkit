import type { CoreDb } from './db.js';

/** Fences the exact run's tokens in the Core attempt transaction. */
export function revokeRunBoundAccessTokensInDb(db: CoreDb, attemptId: string, now: string): void {
  db.sqlite
    .prepare(`UPDATE openkit_access_tokens SET status='revoked', revoked_at=COALESCE(revoked_at,?)
    WHERE run_subject_json IS NOT NULL AND json_extract(run_subject_json,'$.attemptId')=? AND status IN ('active','rotated')`)
    .run(now, attemptId);
}
