import { lstatSync } from 'node:fs';
import { recordWorkspaceAuditEvent } from '../audit-events.js';
import { commandInputHash } from './control-store-input.js';
import {
  ControlProductPreconditionError,
  openControlStoreProductReadHandle,
} from './control-store-product-records.js';
import { assertControlProductWriter } from './control-store-products.js';
import { bindCoreSqlite, type CoreDb, openWorkspaceReadDb, type WorkspaceDb } from './db.js';
import { coreDbPath, workspaceDbPath } from './fs-layout.js';
import {
  readWorkspaceMoveRecord,
  writeWorkspaceMoveMarkerRevision,
} from './workspace-file-records.js';
import {
  type ControlRecoverySourceReactivationInput,
  ControlRecoverySourceReactivationInputSchema,
} from './workspace-reactivation-codecs.js';
import type { WorkspaceRecoveryCliReport } from './workspace-recovery-cli.js';
import {
  finishRecoveryExecution,
  type RecoveryExecution,
  readRecoveryExecution,
  refuseRecovery,
  revokeRecoveryExecution,
} from './workspace-recovery-journal.js';

/** Reads the exact source lifecycle through the existing short, query-only owner; no SQL crosses an await. */
export function readWorkspaceReactivationSource(dataRoot: string, workspaceId: string) {
  const stat = lstatSync(workspaceDbPath(dataRoot, workspaceId), { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size === 0) refuseRecovery('workspace-unavailable');
  const db = openWorkspaceReadDb(dataRoot, workspaceId);
  try {
    const current = readWorkspaceMoveRecord(db.sqlite, workspaceId);
    if (!current) refuseRecovery('workspace-unavailable');
    return { revision: current.revision, movedOut: current.movedOut };
  } finally {
    db.sqlite.close();
  }
}

/** Revalidates the complete original retained selection inside the owning effect. */
function selected(core: CoreDb, input: ControlRecoverySourceReactivationInput): RecoveryExecution {
  const owned = readRecoveryExecution(core, input.backupId);
  if (
    !owned ||
    owned.workspace_id !== input.workspaceId ||
    owned.revision !== input.expectedCoreRevision ||
    commandInputHash(owned.proof) !== input.proofHash
  )
    refuseRecovery('recovery-required');
  return owned;
}

/** Requires the original MOVE marker and its first published revision before undoing it. */
export function requireOriginalWorkspaceMoveMarker(
  current: ReturnType<typeof readWorkspaceReactivationSource>,
  expectedRevision: number,
  owned: RecoveryExecution
): void {
  if (current.revision !== expectedRevision) refuseRecovery('request-conflict');
  if (
    current.revision !== owned.proof.manifest.capturedRevision + 1 ||
    current.movedOut?.backupId !== owned.backup_id ||
    current.movedOut.manifestDigest !== owned.proof.capture.manifestDigest
  )
    refuseRecovery('recovery-required');
}

/** Applies one original stage in its own native savepoint and covering FULL commit, never across databases. */
export function applyControlRecoverySourceReactivation(
  db: CoreDb | WorkspaceDb,
  raw: ControlRecoverySourceReactivationInput
): void {
  assertControlProductWriter(db.sqlite);
  if (!db.sqlite.inTransaction) throw new ControlProductPreconditionError();
  const input = ControlRecoverySourceReactivationInputSchema.parse(raw);
  if (input.stage === 'workspace') {
    if (db.scope !== 'workspace' || db.workspaceId !== input.workspaceId)
      throw new ControlProductPreconditionError();
    const reader = openControlStoreProductReadHandle(coreDbPath(db.dataRoot), { kind: 'server' });
    let owned: RecoveryExecution;
    try {
      owned = selected(bindCoreSqlite(reader.sqlite, db.dataRoot), input);
      if (owned.state !== 'abandoned') refuseRecovery('recovery-required');
    } finally {
      reader.close();
    }
    const current = readWorkspaceMoveRecord(db.sqlite, input.workspaceId);
    if (!current) refuseRecovery('workspace-unavailable');
    requireOriginalWorkspaceMoveMarker(current, input.expectedRevision, owned);
    writeWorkspaceMoveMarkerRevision(db.sqlite, input.workspaceId, input.expectedRevision, null);
    recordWorkspaceAuditEvent({
      workspaceDb: db,
      workspaceId: input.workspaceId,
      action: 'workspace.reactivate',
      resource: `workspace:${input.workspaceId}`,
      outcome: 'succeeded',
      summary: `Reactivated after retiring ${input.backupId}.`,
    });
    return;
  }
  if (db.scope !== 'core') throw new ControlProductPreconditionError();
  const owned = selected(db, input);
  const current = readWorkspaceReactivationSource(db.dataRoot, input.workspaceId);
  if (input.stage === 'revoke') {
    requireOriginalWorkspaceMoveMarker(current, input.expectedRevision, owned);
    // A fresh explicit retry still revokes and increments, even when the earlier revocation committed.
    // This original finished->abandoned update must not use the first-terminal end helper.
    revokeRecoveryExecution(db, owned);
    return;
  }
  if (
    owned.state !== 'abandoned' ||
    input.expectedRevision !== owned.proof.manifest.capturedRevision + 1 ||
    current.movedOut ||
    current.revision !== input.expectedRevision + 1
  )
    refuseRecovery('recovery-required');
  const report: WorkspaceRecoveryCliReport = {
    ...owned.proof.result,
    command: 'reactivate',
    disposition: 'reactivated',
    currentRevision: current.revision,
    nextAction: 'none',
  };
  finishRecoveryExecution(db, input.backupId, 'abandoned', report);
}
