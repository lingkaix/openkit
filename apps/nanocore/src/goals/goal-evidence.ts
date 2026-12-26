import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { GoalEvidenceSchema } from '@openkit/protocol/retained';
import type { z } from 'zod';
import { findCapabilityCallByIdInTx } from '../capability/gateway-storage.js';
import { readItemDigest, readThreadRow } from '../history/history-records.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { GoalFact } from '../storage/lifecycle-bindings-agents.js';

type EvidenceName = Pick<z.output<typeof GoalEvidenceSchema>, 'kind' | 'id'>;
interface FoundEvidence {
  readonly digest: string;
  /** The Thread that it belongs to. Null means that it belongs to the whole Workspace. */
  readonly threadId: string | null;
}

/**
 * The digest that identifies one record as it is now, or null when it cannot serve as evidence of
 * this Goal. Everybody who can read the Goal must be able to read its evidence, so a record from a
 * Thread with a smaller audience does not count.
 */
export function goalEvidenceDigest(
  tx: StorageReadTx,
  { workspaceId, threadId }: GoalFact,
  evidence: EvidenceName
): string | null {
  const found = find(tx, evidence);
  if (!found) return null;
  const owner = { kind: 'workspace' as const, workspaceId };
  if (found.threadId !== null && found.threadId !== threadId) {
    const thread = readThreadRow(tx, owner, found.threadId)?.thread;
    if (!thread) return null;
    const goal = readThreadRow(tx, owner, threadId)?.thread;
    if (
      thread.visibility === 'private' &&
      (goal?.visibility !== 'private' || goal.privateOwnerUserId !== thread.privateOwnerUserId)
    )
      return null;
  }
  return found.digest;
}

function find(tx: StorageReadTx, { kind, id }: EvidenceName): FoundEvidence | null {
  switch (kind) {
    case 'item':
      return readItemDigest(tx, id);
    case 'artifact':
      return (
        tx.get<FoundEvidence>(
          `SELECT content_digest AS digest, thread_id AS threadId FROM artifact_version_heads
           WHERE artifact_id = ? ORDER BY accepted_version_id DESC LIMIT 1`,
          id
        ) ?? null
      );
    case 'capability-call':
      return digested(findCapabilityCallByIdInTx(tx, id));
    case 'evidence-bundle':
      return digested(
        tx.get<{ thread_id: string | null }>(
          `SELECT * FROM evidence_bundles
           WHERE evidence_bundle_id = ? AND import_status NOT IN ('quarantined', 'expired')`,
          id
        )
      );
    case 'knowledge-source':
      // Sources are files of the Knowledge owner. No transaction can prove what one says.
      return null;
  }
}

/** A record of one row is the row itself: any change of it gives another digest. */
function digested(row: { readonly thread_id: string | null } | undefined): FoundEvidence | null {
  return row ? { digest: sha256CanonicalJson(row), threadId: row.thread_id } : null;
}
