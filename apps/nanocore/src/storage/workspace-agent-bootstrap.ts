import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import { ControlProductPreconditionError } from './control-product-writer.js';
import { workspaceHistoryWrites } from './control-store-product-records.js';
import { readDurableOriginalCommitByKey } from './lifecycle-commit-p03.js';
import { commitInSingleFileTransaction } from './receipt-table-writes.js';
import type { WorkspaceAgentBootstrap } from './workspace-agent-bootstrap-codec.js';

/** Publishes one stopped private product baseline and its original, before exposing the destination. */
export function commitWorkspaceAgentBootstrap(
  sqlite: Database.Database,
  input: WorkspaceAgentBootstrap
): void {
  const originalKey = `bootstrap:${input.importRequestKey}`;
  const intent = {
    workspaceId: input.workspaceId,
    generation: input.generation,
    digest: sha256CanonicalJson(input),
  };
  const writes = workspaceHistoryWrites(sqlite, input);
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const original = readDurableOriginalCommitByKey(db, originalKey);
      if (original) {
        if (original.committedState !== 'Stopped' || original.intentJson !== JSON.stringify(intent))
          throw new ControlProductPreconditionError();
        return { kind: 'idempotent', value: undefined };
      }
      return writes.readEvidence();
    },
    writes.verifyGate,
    writes.commitDurableState,
    () => ({
      originalKey,
      ownerModule: 'History',
      objectName: 'Agent',
      committedState: 'Stopped',
      intent,
      committedAt: input.timestamp,
    })
  );
}
