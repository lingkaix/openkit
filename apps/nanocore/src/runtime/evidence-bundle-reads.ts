import type { EvidenceBundleRecord } from '@openkit/protocol/retained';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import {
  type EvidenceBundleRow,
  evidenceBundleFromRow,
} from '../storage/evidence-bundle-records.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import { readThreadRow } from './history-records.js';
import {
  type RuntimeEvidence,
  type RuntimeEvidenceRow,
  runtimeEvidenceFromRow,
} from './runtime-evidence-v1.js';
import type { WorkspaceHistoryScope } from './work-history.js';

/** Tells for each record whether the caller may see its Thread. A record without one is for all. */
function readableThreads(tx: StorageReadTx, owner: HistoryRequest['owner'], caller: StorageCaller) {
  const visible = new Map<string, boolean>();
  return (threadId: string | null): boolean => {
    if (threadId === null) return true;
    let answer = visible.get(threadId);
    if (answer === undefined) {
      const row = readThreadRow(tx, owner, threadId);
      answer = row !== null && mayReadThreadRecord(row.thread, caller);
      visible.set(threadId, answer);
    }
    return answer;
  };
}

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
      const mayRead = readableThreads(ctx.tx, owner, caller);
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
  runtime: {
    kind: 'read',
    op: 'history.runtime-evidence.list',
    families: ['workspace'],
    validateInput: parseHistoryRequest,
    bindSubject: ({ owner }: HistoryRequest) => historyDbKey(owner),
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as RuntimeEvidence[],
    handler: ({ tx }, { owner, caller }: HistoryRequest) => {
      const mayRead = readableThreads(tx, owner, caller);
      return tx
        .all<RuntimeEvidenceRow>(
          `SELECT schema_version AS schemaVersion, * FROM runtime_evidence
           ORDER BY created_at, runtime_evidence_id`
        )
        .filter((row) => mayRead(row.thread_id))
        .map(runtimeEvidenceFromRow);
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

/** Lists what the Worker environments of one Workspace did, as far as the caller may see it. */
export async function listRuntimeEvidence(
  scope: WorkspaceHistoryScope
): Promise<RuntimeEvidence[]> {
  const { dataRoot, owner, caller, signal } = scope;
  const target = await workspaceTarget(dataRoot, owner.workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    evidenceBundleReadOperations.ops.runtime,
    { owner, caller },
    { signal }
  );
}
