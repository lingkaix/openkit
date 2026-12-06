import { and, eq, isNull } from 'drizzle-orm';
import type { CoreDb } from './db.js';
import { vaultInjectionReceipts } from './schema/index.js';

/** Fences the exact run's tokens and mediated custody in the Core attempt transaction. */
export function revokeRunBoundAccessTokensInDb(
  db: CoreDb,
  attemptId: string,
  agentSessionId: string | null,
  now: string
): void {
  db.sqlite
    .prepare(`UPDATE openkit_access_tokens SET status='revoked', revoked_at=COALESCE(revoked_at,?)
    WHERE run_subject_json IS NOT NULL AND json_extract(run_subject_json,'$.attemptId')=? AND status IN ('active','rotated')`)
    .run(now, attemptId);
  if (agentSessionId === null) return;
  // A run fence ends local access to a mediated handle. It does not recall guest bytes or revoke the grant.
  db.db
    .update(vaultInjectionReceipts)
    .set({ custodyReleasedAt: now })
    .where(
      and(
        eq(vaultInjectionReceipts.agentSessionId, agentSessionId),
        eq(vaultInjectionReceipts.attemptId, attemptId),
        eq(vaultInjectionReceipts.exposureClass, 'mediated-handle'),
        isNull(vaultInjectionReceipts.custodyReleasedAt)
      )
    )
    .run();
}
