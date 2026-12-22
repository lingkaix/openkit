import type { EvidenceBundleRecord } from '@openkit/protocol/retained';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { defineOwnerStorageOperations } from '../storage/core-write-operation-table.js';
import {
  type EvidenceBundleRow,
  evidenceBundleFromRow,
} from '../storage/evidence-bundle-records.js';
import { mayReadThreadRecord } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import { readThreadRow } from './history-records.js';
import type { WorkspaceHistoryScope } from './work-history.js';

/** Reads of the evidence index of one Workspace. The bodies of Worker observations are not in it. */
export const evidenceBundleReadOperations = defineOwnerStorageOperations('History', {
  list: {
    kind: 'read',
    op: 'history.evidence-bundle.list',
    families: ['workspace'],
    validateInput: parseHistoryRequest,
    bindSubject: ({ owner }: HistoryRequest) => historyDbKey(owner),
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as EvidenceBundleRecord[],
    handler: (ctx, { owner, caller }: HistoryRequest) => {
      const visible = new Map<string, boolean>();
      const mayRead = (threadId: string | null): boolean => {
        if (threadId === null) return true;
        let answer = visible.get(threadId);
        if (answer === undefined) {
          const row = readThreadRow(ctx.tx, owner, threadId);
          answer = row !== null && mayReadThreadRecord(row.thread, caller);
          visible.set(threadId, answer);
        }
        return answer;
      };
      return ctx.tx
        .all<EvidenceBundleRow>(
          `SELECT * FROM evidence_bundles WHERE source_kind <> 'work-observation-body'
           ORDER BY created_at, evidence_bundle_id`
        )
        .filter((row) => mayRead(row.thread_id))
        .map((row) => evidenceBundleFromRow(row))
        .map((bundle) =>
          // Where the raw records of a Worker are kept is not for readers of the product.
          bundle.sourceKind === 'worker-runtime-provenance-raw'
            ? { ...bundle, rawEvidenceRefs: [] }
            : bundle
        );
    },
  },
});

/** Lists the evidence bundles of one Workspace that the caller may see, oldest first. */
export async function listEvidenceBundles(
  scope: WorkspaceHistoryScope
): Promise<EvidenceBundleRecord[]> {
  const { dataRoot, owner, caller, signal } = scope;
  const target = await workspaceTarget(dataRoot, owner.workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    evidenceBundleReadOperations.ops.list,
    { owner, caller },
    { signal }
  );
}
