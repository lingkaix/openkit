import { resolve } from 'node:path';
import { isEntityId } from '@openkit/protocol';
import { readWorkspaceLifecycleAtRoot } from './control-store-worker-client.js';
import {
  assertSelectedWorkspaceWritable,
  bindWorkspaceSqlite,
  type CoreDb,
  openWorkspaceReadDb,
} from './db.js';
import { workspaceDbPath } from './fs-layout.js';
import { abandonCapture, inspectCapture } from './workspace-capture-protection.js';
import { nativeProductScope, readNativeProduct } from './workspace-file-records.js';
import type {
  WorkspaceRecoveryCliArgs,
  WorkspaceRecoveryCliReport,
  WorkspaceRecoverySelection,
} from './workspace-recovery-cli.js';
import {
  finishRecoveryExecution,
  type OfflineRecoveryAuthority,
  openRecoveryDatabase,
  type RecoveryExecution,
  readRecoveryExecution,
  refuseRecovery,
  withRecoveryRoot,
} from './workspace-recovery-journal.js';

/** Exact process-crash boundaries; internal dependencies only, never operator input. */
export type WorkspaceRecoveryBoundary =
  | 'before-moved-out-commit'
  | 'after-moved-out-commit'
  | 'before-seal-publication'
  | 'after-seal-publication'
  | 'before-target-rename'
  | 'after-target-rename'
  | 'before-registration-commit'
  | 'after-registration-commit';
export type WorkspaceMoveOutInput = Omit<
  Extract<WorkspaceRecoveryCliArgs, { command: 'move-out' }>,
  'command'
> & {
  readonly expectedRelease?: import('./workspace-backup-bundle.js').WorkspaceBackupManifest['release'];
};
export type WorkspaceReactivateInput = Omit<
  Extract<WorkspaceRecoveryCliArgs, { command: 'reactivate' }>,
  'command'
>;
export interface WorkspaceRecoverySelectedInput {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly selection: WorkspaceRecoverySelection;
  /** CLI supplies the current installed release when completing an unfinished decision. */
  readonly expectedRelease?: WorkspaceMoveOutInput['expectedRelease'];
}
/** Reads native Workspace lifecycle without creating or recovering a missing database. */
function source(dataRoot: string, workspaceId: string) {
  assertSelectedWorkspaceWritable(dataRoot, workspaceId);
  const db = openRecoveryDatabase(workspaceDbPath(dataRoot, workspaceId));
  const row = db
    .prepare('SELECT revision, record_json FROM control_workspaces WHERE id=?')
    .get(workspaceId) as { revision: number; record_json: string } | undefined;
  if (!row) {
    db.close();
    refuseRecovery('workspace-unavailable');
  }
  return {
    db,
    row,
    record: JSON.parse(row.record_json) as {
      movedOut?: { backupId: string; manifestDigest: string };
    },
  };
}
/** Resolves only retained ownership, never a bundle-selected request. */
export function selectRecoveryAdmission(
  core: CoreDb,
  input: WorkspaceRecoverySelectedInput
): RecoveryExecution {
  const id =
    input.selection.kind === 'capture' ? input.selection.backupId : input.selection.requestId;
  const row = readRecoveryExecution(core, id);
  if (!row || row.workspace_id !== input.workspaceId) refuseRecovery('recovery-required');
  return row;
}
/** A failed copy may retain only the original Workspace capture record, with no complete manifest. */
function incompleteCapture(
  input: WorkspaceRecoverySelectedInput,
  command: 'inspect' | 'abandon'
): WorkspaceRecoveryCliReport {
  if (input.selection.kind !== 'capture') refuseRecovery('recovery-required');
  const current = source(input.dataRoot, input.workspaceId);
  try {
    const scoped = bindWorkspaceSqlite(current.db, input.dataRoot, input.workspaceId);
    let capture = inspectCapture(scoped, input.workspaceId, input.selection.backupId);
    if (!capture) refuseRecovery('recovery-required');
    if (command === 'abandon') {
      if (current.record.movedOut) refuseRecovery('workspace-moved-out');
      capture = abandonCapture(scoped, input.workspaceId, input.selection.backupId);
    }
    return {
      command,
      workspaceId: input.workspaceId,
      selection: input.selection,
      currentRevision: current.row.revision,
      disposition:
        capture.state === 'abandoned'
          ? 'abandoned'
          : capture.state === 'finished'
            ? 'sealed'
            : 'pending',
      droppedSourceMemberIds: [],
      restrictedRecovery: false,
      nextAction: capture.state === 'active' ? 'abandon' : 'none',
    };
  } finally {
    current.db.close();
  }
}
// A stopped MOVE has a Core admission and no Workspace capture row.
function stoppedMoveRevision(core: CoreDb, row: RecoveryExecution): number | undefined {
  const capture = row.proof.input;
  if (
    capture.command !== 'capture' ||
    capture.purpose !== 'move' ||
    capture.source.kind !== 'stopped-data-root'
  )
    return undefined;
  const archived = readWorkspaceLifecycleAtRoot(core.dataRoot, row.workspace_id);
  if (archived?.state !== 'archived' || archived.generation === null)
    refuseRecovery('recovery-required');
  return archived.revision;
}

/** Resolves the capture owner under the Workspace freeze before changing either store. */
export function abandonWorkspaceCapture(
  core: CoreDb,
  input: WorkspaceRecoverySelectedInput,
  offline?: OfflineRecoveryAuthority
): WorkspaceRecoveryCliReport {
  if (input.selection.kind !== 'capture' || resolve(core.dataRoot) !== resolve(input.dataRoot))
    refuseRecovery('recovery-required');
  const { backupId } = input.selection;
  const row = readRecoveryExecution(core, backupId);
  if (row && row.workspace_id !== input.workspaceId) refuseRecovery('recovery-required');
  if (!row) return incompleteCapture(input, 'abandon');
  const revision = stoppedMoveRevision(core, row);
  if (revision === undefined) return incompleteCapture(input, 'abandon');
  // Only the stopped operator owns the root lock for this Core decision.
  if (!offline) refuseRecovery('recovery-required');
  if (row.state === 'abandoned' && row.proof.result.disposition === 'abandoned')
    return row.proof.result;
  if (row.state !== 'prepared') refuseRecovery('request-conflict');
  const report = {
    ...row.proof.result,
    command: 'abandon' as const,
    disposition: 'abandoned' as const,
    selection: input.selection,
    currentRevision: revision,
    nextAction: 'none' as const,
  };
  finishRecoveryExecution(core, backupId, 'abandoned', report);
  return report;
}

/** Projects an exact Core-owned recovery without opening or changing candidate bytes. */
export function inspectWorkspaceRecoveryAtCore(
  core: CoreDb,
  input: WorkspaceRecoverySelectedInput,
  current?: { readonly revision: number; readonly movedOut: boolean }
): WorkspaceRecoveryCliReport {
  if (resolve(core.dataRoot) !== resolve(input.dataRoot)) refuseRecovery('recovery-required');
  const row = selectRecoveryAdmission(core, input);
  return {
    ...row.proof.result,
    command: 'inspect',
    disposition: current?.movedOut
      ? 'moved-out'
      : row.state === 'abandoned'
        ? 'abandoned'
        : row.state === 'finished'
          ? row.proof.result.disposition
          : input.selection.kind === 'capture'
            ? 'prepared'
            : 'quarantined',
    selection: input.selection,
    ...(current ? { currentRevision: current.revision } : {}),
    nextAction:
      row.state !== 'prepared' ? 'none' : input.selection.kind === 'capture' ? 'finish' : 'abandon',
  };
}
/** Offline inspection keeps its root lock and delegates retained Core report selection. */
export async function inspectWorkspaceRecovery(
  input: WorkspaceRecoverySelectedInput
): Promise<WorkspaceRecoveryCliReport> {
  return withRecoveryRoot(input.dataRoot, async (core) => {
    const id =
      input.selection.kind === 'capture' ? input.selection.backupId : input.selection.requestId;
    const selected = readRecoveryExecution(core, id);
    if (!selected) return incompleteCapture(input, 'inspect');
    if (input.selection.kind !== 'capture') return inspectWorkspaceRecoveryAtCore(core, input);
    if (selected.workspace_id !== input.workspaceId) refuseRecovery('recovery-required');
    const revision = stoppedMoveRevision(core, selected);
    if (revision !== undefined)
      return inspectWorkspaceRecoveryAtCore(core, input, { revision, movedOut: false });
    const current = source(input.dataRoot, input.workspaceId);
    try {
      return inspectWorkspaceRecoveryAtCore(core, input, {
        revision: current.row.revision,
        movedOut: !!current.record.movedOut,
      });
    } finally {
      current.db.close();
    }
  });
}

/** Reads exact retained source facts without creating a database or decoding away moved-out lineage. */
export function readWorkspaceCaptureRecoveryAtCore(
  core: CoreDb,
  input: WorkspaceRecoverySelectedInput
) {
  if (resolve(core.dataRoot) !== resolve(input.dataRoot) || input.selection.kind !== 'capture')
    refuseRecovery('recovery-required');
  const db = (() => {
    try {
      return openWorkspaceReadDb(core.dataRoot, input.workspaceId);
    } catch {
      return refuseRecovery('recovery-required');
    }
  })();
  try {
    const row = readNativeProduct(
      nativeProductScope(core.dataRoot, { kind: 'workspace', workspaceId: input.workspaceId }),
      'workspace',
      input.workspaceId
    );
    const capture = inspectCapture(db, input.workspaceId, input.selection.backupId);
    if (!row || !capture) refuseRecovery('recovery-required');
    const movedOut = row.record.movedOut as
      | {
          backupId: string;
          manifestDigest: string;
        }
      | undefined;
    if (
      movedOut !== undefined &&
      (!movedOut ||
        !isEntityId('wsbak', movedOut.backupId) ||
        !/^sha256:[0-9a-f]{64}$/.test(movedOut.manifestDigest))
    )
      refuseRecovery('recovery-required');
    return {
      revision: row.revision,
      movedOut,
      capture,
      owned: readRecoveryExecution(core, input.selection.backupId),
    };
  } finally {
    db.sqlite.close();
  }
}
