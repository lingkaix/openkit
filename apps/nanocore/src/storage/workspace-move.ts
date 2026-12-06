import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isEntityId } from '@openkit/protocol';
import {
  assertCanonicalDirectory,
  publishDurableFile,
  removeDurableFile,
  syncCanonicalTree,
} from '@openkit/storage';
import { commandInputHash } from './control-store-input.js';
import { applyControlRecoveryMoveOut } from './control-store-recovery.js';
import type { WorkspaceFrozenAdmission } from './control-store-worker-client.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
} from './control-store-worker-client.js';
import {
  assertSelectedWorkspaceWritable,
  bindWorkspaceSqlite,
  type CoreDb,
  openWorkspaceReadDb,
} from './db.js';
import { readDataRootLayoutMarker, workspaceDbPath } from './fs-layout.js';
import {
  assertWorkspaceBackupCut,
  inspectWorkspaceSnapshot,
  readWorkspaceBackupManifest,
  stageWorkspaceBackup,
  WORKSPACE_BACKUP_POLICY,
  type workspaceSnapshotOperationPolicy,
} from './workspace-backup.js';
import { readWorkspaceSnapshotMetadata } from './workspace-backup-bundle.js';
import {
  abandonCapture,
  completeCapture,
  inspectCapture,
  protectCapture,
} from './workspace-capture-protection.js';
import { nativeProductScope, readNativeProduct } from './workspace-file-records.js';
import type { ControlRecoverySourceReactivationInput } from './workspace-reactivation-codecs.js';
import {
  readWorkspaceReactivationSource,
  requireOriginalWorkspaceMoveMarker,
} from './workspace-reactivation-native.js';
import type {
  WorkspaceRecoveryCliArgs,
  WorkspaceRecoveryCliReport,
  WorkspaceRecoverySelection,
} from './workspace-recovery-cli.js';
import { WorkspaceRecoveryError } from './workspace-recovery-error.js';
import {
  bindWorkspaceCaptureNativeOwner,
  captureRecoveryOrigin,
  finishRecoveryExecution,
  openRecoveryDatabase,
  prepareRecoveryExecution,
  publishRecoveryProof,
  type RecoveryExecution,
  type RecoveryProof,
  readRecoveryExecution,
  recoveryReport,
  refuseRecovery,
  withRecoveryRoot,
} from './workspace-recovery-journal.js';
import type { ControlRecoverySourcePreparationInput } from './workspace-recovery-target-codecs.js';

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
/** Production omits this dependency; independent child-process tests may exit at a boundary. */
export interface WorkspaceRecoveryDependencies {
  readonly atBoundary?: (point: WorkspaceRecoveryBoundary) => void;
}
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
/** Finishes the source transaction before any transferable completion marker can exist. */
export async function moveOutWorkspace(
  input: WorkspaceMoveOutInput,
  deps: WorkspaceRecoveryDependencies = {}
): Promise<WorkspaceRecoveryCliReport> {
  return withRecoveryRoot(input.dataRoot, async (core, fileAdmission) => {
    let owned = readRecoveryExecution(core, input.backupId);
    const manifest = owned?.proof.manifest ?? readWorkspaceBackupManifest(input.bundleRoot);
    if (
      (!owned && (!input.expectedRelease || existsSync(join(input.bundleRoot, 'seal.json')))) ||
      (owned &&
        (owned.workspace_id !== input.workspaceId ||
          owned.state === 'abandoned' ||
          resolve(input.bundleRoot) !== owned.candidate_ref))
    )
      refuseRecovery('recovery-required');
    if (
      manifest.backupId !== input.backupId ||
      manifest.workspaceId !== input.workspaceId ||
      manifest.sourceDeploymentId !== readDataRootLayoutMarker(input.dataRoot).deploymentId
    )
      refuseRecovery('request-conflict');
    const { db, row, record } = source(input.dataRoot, input.workspaceId);
    let revision = row.revision;
    try {
      if (input.expectedRevision !== manifest.capturedRevision) refuseRecovery('request-conflict');
      if (
        record.movedOut &&
        (record.movedOut.backupId !== input.backupId ||
          record.movedOut.manifestDigest !== owned?.proof.capture.manifestDigest)
      )
        refuseRecovery('recovery-required');
      if (record.movedOut && revision !== manifest.capturedRevision + 1)
        refuseRecovery('recovery-required');
      if (!record.movedOut && revision !== input.expectedRevision)
        refuseRecovery('request-conflict');
      const temporary = mkdtempSync(join(input.dataRoot, 'server/runtime/.move-verify-'));
      try {
        const staged = await stageWorkspaceBackup({
          ...WORKSPACE_BACKUP_POLICY,
          bundleRoot: input.bundleRoot,
          stagingParent: temporary,
          expectedRelease: input.expectedRelease ?? manifest.release,
          admission: fileAdmission,
          candidateRoot: join(temporary, 'candidate'),
          expectedWorkspaceId: input.workspaceId,
          expectedSourceDeploymentId: manifest.sourceDeploymentId,
          purpose: 'move',
          allowPreparedMove: true,
        });
        if (owned && staged.report.manifestDigest !== owned.proof.capture.manifestDigest)
          refuseRecovery('request-conflict');
        if (!owned) {
          assertWorkspaceBackupCut(input.dataRoot, staged.candidateRoot, manifest, core);
          protectCapture(
            bindWorkspaceSqlite(db, input.dataRoot, input.workspaceId),
            input.workspaceId,
            input.backupId
          );
          prepareRecoveryExecution(core, input.backupId, resolve(input.bundleRoot), {
            input: { command: 'move-out', ...input },
            manifest,
            capture: staged.report,
            result: recoveryReport('capture', 'prepared', staged.report),
          });
          owned = readRecoveryExecution(core, input.backupId)!;
        }
      } finally {
        rmSync(temporary, { recursive: true, force: true });
      }
      if (!owned) refuseRecovery('recovery-required');
      const capture = owned.proof.capture;
      if (!record.movedOut) {
        db.transaction(() => {
          applyControlRecoveryMoveOut(bindWorkspaceSqlite(db, input.dataRoot, input.workspaceId), {
            workspaceId: input.workspaceId,
            captureId: input.backupId,
            expectedRevision: revision,
            manifestDigest: capture.manifestDigest,
          });
          deps.atBoundary?.('before-moved-out-commit');
        }).immediate();
        revision++;
        deps.atBoundary?.('after-moved-out-commit');
      }
      const report: WorkspaceRecoveryCliReport = {
        ...owned.proof.result,
        command: 'move-out',
        disposition: 'moved-out',
        currentRevision: revision,
        nextAction: 'reactivate',
      };
      deps.atBoundary?.('before-seal-publication');
      const seal = join(input.bundleRoot, 'seal.json');
      if (!existsSync(seal))
        writeFileSync(
          seal,
          JSON.stringify({
            format: 'openkit-workspace-backup-seal',
            version: 1,
            backupId: input.backupId,
            purpose: 'move',
            manifestDigest: capture.manifestDigest,
          }),
          { flag: 'wx', mode: 0o600 }
        );
      syncCanonicalTree(input.bundleRoot);
      deps.atBoundary?.('after-seal-publication');
      const scoped = bindWorkspaceSqlite(db, input.dataRoot, input.workspaceId);
      if (inspectCapture(scoped, input.workspaceId, input.backupId)?.state === 'active')
        completeCapture(scoped, input.workspaceId, input.backupId);
      core.sqlite
        .transaction(() => {
          finishRecoveryExecution(core, input.backupId, 'finished', report);
        })
        .immediate();
      return report;
    } finally {
      db.close();
    }
  });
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
/** Finishes only an existing source capture; target admission has its own placement owner. */
export async function finishWorkspaceMove(
  input: WorkspaceRecoverySelectedInput,
  deps: WorkspaceRecoveryDependencies = {}
): Promise<WorkspaceRecoveryCliReport> {
  const owned = await withRecoveryRoot(input.dataRoot, async (core) =>
    selectRecoveryAdmission(core, input)
  );
  if (owned.state === 'abandoned') refuseRecovery('recovery-required');
  const result = await moveOutWorkspace(
    {
      dataRoot: input.dataRoot,
      workspaceId: input.workspaceId,
      backupId: owned.backup_id,
      bundleRoot: owned.candidate_ref,
      expectedRevision: owned.proof.manifest.capturedRevision,
      ...(input.expectedRelease ? { expectedRelease: input.expectedRelease } : {}),
    },
    deps
  );
  return { ...result, command: 'finish', selection: input.selection };
}
/** Revokes publication durably before retiring the local seal and reopening source admission. */
export async function reactivateWorkspace(
  input: WorkspaceReactivateInput
): Promise<WorkspaceRecoveryCliReport> {
  if (!input.acknowledgeTargetFenced || !input.acknowledgeCopiesRetired)
    refuseRecovery('invalid-arguments');
  return withRecoveryRoot(input.dataRoot, async (core) => {
    const owned = readRecoveryExecution(core, input.backupId);
    if (!owned || owned.workspace_id !== input.workspaceId) refuseRecovery('recovery-required');
    const current = readWorkspaceReactivationSource(input.dataRoot, input.workspaceId);
    const replay =
      owned.state === 'abandoned' &&
      !current.movedOut &&
      current.revision === owned.proof.manifest.capturedRevision + 2 &&
      input.expectedRevision === current.revision - 1;
    if (!replay) requireOriginalWorkspaceMoveMarker(current, input.expectedRevision, owned);
    const client = getControlStoreWorkerClient();
    const dataRoot = resolve(core.dataRoot);
    const scope = nativeProductScope(dataRoot, { kind: 'server' });
    const database = `core:${scope.path}`;
    const opened: string[] = [];
    const proofHash = commandInputHash(owned.proof);
    let expectedCoreRevision = owned.revision;
    const selected = () => {
      const latest = readRecoveryExecution(core, input.backupId);
      if (
        !latest ||
        latest.workspace_id !== input.workspaceId ||
        latest.revision !== expectedCoreRevision ||
        commandInputHash(latest.proof) !== proofHash
      )
        refuseRecovery('recovery-required');
      return latest;
    };
    const stage = (value: ControlRecoverySourceReactivationInput['stage']) => ({
      stage: value,
      workspaceId: input.workspaceId,
      backupId: input.backupId,
      expectedRevision: input.expectedRevision,
      expectedCoreRevision,
      proofHash,
    });
    let result: { ok: true; report: WorkspaceRecoveryCliReport } | { ok: false; error: unknown };
    try {
      opened.push(database);
      await client.open({
        database,
        path: scope.path,
        create: false,
        initialize: 'core',
        dataRoot,
        productOwner: scope.owner,
        contentMount: scope.contentMount,
      });
      selected();
      if (!replay) {
        await client.recoverySourceReactivation(database, stage('revoke'));
        expectedCoreRevision += 1;
        if (selected().state !== 'abandoned') refuseRecovery('recovery-required');
        await removeDurableFile({ destinationPath: join(owned.candidate_ref, 'seal.json') });
        if (selected().state !== 'abandoned') refuseRecovery('recovery-required');
        const workspace = nativeProductScope(dataRoot, {
          kind: 'workspace',
          workspaceId: input.workspaceId,
        });
        const workspaceDatabase = `workspace:${workspace.path}`;
        opened.push(workspaceDatabase);
        await client.open({
          database: workspaceDatabase,
          path: workspace.path,
          create: false,
          initialize: 'workspace',
          dataRoot,
          productOwner: workspace.owner,
          contentMount: workspace.contentMount,
        });
        selected();
        await client.recoverySourceReactivation(workspaceDatabase, stage('workspace'));
      }
      selected();
      await client.recoverySourceReactivation(database, stage('report'));
      const finished = readRecoveryExecution(core, input.backupId);
      if (!finished || finished.state !== 'abandoned' || finished.revision !== expectedCoreRevision)
        refuseRecovery('recovery-required');
      result = { ok: true, report: finished.proof.result };
    } catch (error) {
      result = {
        ok: false,
        error:
          error instanceof ControlStoreWorkerError &&
          error.domain?.operation === 'recovery-source-reactivation'
            ? new WorkspaceRecoveryError(error.domain.code, error.domain.message)
            : error,
      };
    }
    // Close or terminate both real native owners before the original stopped root lock can release.
    // Cleanup failure never replaces the earlier deciding failure.
    let closeFailed = false;
    for (const name of opened.reverse()) {
      try {
        await client.close(name);
      } catch (error) {
        closeFailed = true;
        if (result.ok) result = { ok: false, error };
      }
    }
    if (closeFailed) {
      try {
        await client.shutdown();
      } catch {
        // The existing shutdown always joins termination; retain the original failure.
      }
    }
    if (!result.ok) throw result.error;
    return result.report;
  });
}
/** Ends prepared source protection; retained content and holds are never deleted. */
export async function abandonWorkspaceMove(
  input: WorkspaceRecoverySelectedInput
): Promise<WorkspaceRecoveryCliReport> {
  return withRecoveryRoot(input.dataRoot, async (core) => {
    const id =
      input.selection.kind === 'capture' ? input.selection.backupId : input.selection.requestId;
    if (!readRecoveryExecution(core, id)) return incompleteCapture(input, 'abandon');
    const owned = selectRecoveryAdmission(core, input);
    if (owned.state === 'finished') refuseRecovery('request-conflict');
    const current = source(input.dataRoot, input.workspaceId);
    try {
      if (current.record.movedOut) refuseRecovery('workspace-moved-out');
      finishRecoveryExecution(core, owned.admission_id, 'abandoned');
      abandonCapture(
        bindWorkspaceSqlite(current.db, input.dataRoot, input.workspaceId),
        input.workspaceId,
        owned.backup_id
      );
      return {
        ...owned.proof.result,
        command: 'abandon',
        disposition: 'abandoned',
        selection: input.selection,
        nextAction: 'none',
      };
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

/** Binds the existing source lifecycle to its exact current freeze, native file and original Core proof. */
function sourceCaptureOwner(
  policy: ReturnType<typeof workspaceSnapshotOperationPolicy>,
  input: WorkspaceRecoverySelectedInput,
  freeze: WorkspaceFrozenAdmission
) {
  policy.currentAuthority();
  if (input.selection.kind !== 'capture' || resolve(input.dataRoot) !== resolve(policy.dataRoot))
    refuseRecovery('recovery-required');
  const captureId = input.selection.backupId;
  const generation = join(
    policy.dataRoot,
    'server/backups/workspaces',
    input.workspaceId,
    captureId
  );
  const bindSource = () =>
    bindWorkspaceCaptureNativeOwner(
      policy.coreDb,
      input.workspaceId,
      captureId,
      freeze,
      policy.currentAuthority
    );
  let call = bindSource();
  let proof = readRecoveryExecution(policy.coreDb, captureId);
  const current = () => {
    policy.currentAuthority();
    if (
      !getControlStoreWorkerClient().ownsWorkspaceRecoveryOrigin(
        policy.dataRoot,
        input.workspaceId,
        freeze,
        captureRecoveryOrigin(policy.coreDb, input.workspaceId, captureId)
      )
    )
      refuseRecovery('recovery-required');
    if (
      !getControlStoreWorkerClient().isWorkspaceRecoveryBinding(
        policy.dataRoot,
        input.workspaceId,
        freeze,
        call.binding
      )
    )
      refuseRecovery('recovery-required');
    const facts = readWorkspaceCaptureRecoveryAtCore(policy.coreDb, input);
    if (
      !isDeepStrictEqual(facts.owned, proof) ||
      (proof && proof.candidate_ref !== resolve(generation))
    )
      refuseRecovery('recovery-required');
    return facts;
  };
  const client = getControlStoreWorkerClient();
  /** Keeps the four original Core stages separate from source SQL and intervening durable file effects. */
  const publishCore = async (
    kind: ControlRecoverySourcePreparationInput['kind'],
    stageProof: RecoveryProof
  ): Promise<void> => {
    current();
    const scope = nativeProductScope(policy.dataRoot, { kind: 'server' });
    if (policy.coreDb.scope !== 'core' || policy.coreDb.sqlite.name !== scope.path)
      refuseRecovery('recovery-required');
    const database = `core:${scope.path}`;
    await client.open({
      database,
      path: scope.path,
      dataRoot: policy.dataRoot,
      create: false,
      initialize: 'core',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    current();
    const common = {
      admissionId: captureId,
      workspaceId: input.workspaceId,
      authority: { mode: 'source' as const, actor: policy.actor },
    };
    const selection =
      kind === 'source-prepare'
        ? { ...common, kind }
        : proof
          ? {
              ...common,
              kind,
              expectedRevision: proof.revision,
              proofHash: commandInputHash(proof.proof),
            }
          : refuseRecovery('recovery-required');
    const file = await publishRecoveryProof(
      policy.dataRoot,
      stageProof,
      policy.verification.admission
    );
    current();
    await client.recoveryTargetPreparation(database, { ...selection, file }, freeze, current);
    // Refresh only after the covering ACK; unknown outcomes retain the original proof projection.
    proof = readRecoveryExecution(policy.coreDb, captureId);
    if (kind === 'source-prepare') call = bindSource();
    current();
  };
  return {
    captureId,
    generation,
    get call() {
      return call;
    },
    current,
    publishCore,
    client,
  };
}

/** Completes the original verified source capture; a MOVE marker follows the native source tuple. */
export async function finishWorkspaceCaptureAtCore(
  policy: ReturnType<typeof workspaceSnapshotOperationPolicy>,
  input: WorkspaceRecoverySelectedInput,
  freeze: WorkspaceFrozenAdmission
): Promise<WorkspaceRecoveryCliReport> {
  let owner = sourceCaptureOwner(policy, input, freeze);
  let facts = owner.current();
  if (facts.capture.state === 'abandoned' || facts.owned?.state === 'abandoned')
    refuseRecovery('request-conflict');
  const verified = await inspectWorkspaceSnapshot(
    { workspaceId: input.workspaceId, backupId: owner.captureId },
    policy,
    freeze
  );
  facts = owner.current();
  const move = verified.manifest.purpose === 'move';
  if (!move && (facts.movedOut || facts.owned)) refuseRecovery('recovery-required');
  if (move && !facts.owned) {
    // The full inspector compared this manifested, still-fenced source with its cut before
    // cleanup. Retain the same original source admission used by the stopped path.
    if (facts.movedOut || facts.capture.state !== 'active') refuseRecovery('recovery-required');
    await owner.publishCore('source-prepare', {
      input: {
        command: 'move-out',
        dataRoot: input.dataRoot,
        workspaceId: input.workspaceId,
        backupId: owner.captureId,
        bundleRoot: owner.generation,
        expectedRevision: verified.manifest.capturedRevision,
      },
      manifest: verified.manifest,
      capture: verified.report,
      result: recoveryReport('capture', 'prepared', verified.report),
    });
    // Native OPEN must use the binding for the proof that source preparation just committed.
    owner = sourceCaptureOwner(policy, input, freeze);
    facts = owner.current();
  }
  if (
    move &&
    (!facts.owned ||
      facts.owned.proof.capture.manifestDigest !== verified.report.manifestDigest ||
      !isDeepStrictEqual(facts.owned.proof.manifest, verified.manifest))
  )
    refuseRecovery('request-conflict');
  if (facts.owned?.state === 'finished' && facts.capture.state !== 'finished')
    refuseRecovery('recovery-required');
  const assertSource = () => {
    const current = owner.current();
    if (
      move
        ? current.revision !== verified.manifest.capturedRevision + 1 ||
          current.movedOut?.backupId !== owner.captureId ||
          current.movedOut.manifestDigest !== verified.report.manifestDigest
        : !!current.movedOut
    )
      refuseRecovery('recovery-required');
    return current;
  };
  if (facts.capture.state === 'active') {
    await owner.client.open(owner.call.binding.command, owner.call);
    facts = owner.current();
    if ((!move && facts.movedOut) || facts.capture.state !== 'active')
      refuseRecovery('request-conflict');
    if (move) {
      await owner.client.recoveryMoveOut(
        owner.call.binding.command.database,
        {
          workspaceId: input.workspaceId,
          captureId: owner.captureId,
          expectedRevision: verified.manifest.capturedRevision,
          manifestDigest: verified.report.manifestDigest,
        },
        owner.call
      );
      facts = assertSource();
      if (facts.capture.state !== 'active') refuseRecovery('request-conflict');
      const seal = join(owner.generation, 'seal.json');
      if (!existsSync(seal)) {
        const bytes = JSON.stringify({
          format: 'openkit-workspace-backup-seal',
          version: 1,
          backupId: owner.captureId,
          purpose: 'move',
          manifestDigest: verified.report.manifestDigest,
        });
        const reservation = policy.verification.admission.reserve({
          stagingBytes: 0n,
          extractionBytes: 0n,
          derivativeBytes: 0n,
          publicationBytes: BigInt(Buffer.byteLength(bytes)),
        });
        try {
          reservation.assertAvailable();
          assertSource();
          await publishDurableFile({ destinationPath: seal, bytes });
          reservation.recordWritten(Buffer.byteLength(bytes));
        } finally {
          reservation.release();
        }
        assertSource();
      }
    }
    const metadata = await readWorkspaceSnapshotMetadata({
      ...policy.verification,
      dataRoot: policy.dataRoot,
      workspaceId: input.workspaceId,
      backupId: owner.captureId,
    });
    facts = assertSource();
    if (
      metadata.manifestDigest !== verified.report.manifestDigest ||
      facts.capture.state !== 'active'
    )
      refuseRecovery('recovery-required');
    // Retry may find a marker whose publication failed after link but before directory sync.
    syncCanonicalTree(owner.generation);
    assertSource();
    await owner.client.recoveryCapture(
      owner.call.binding.command.database,
      {
        workspaceId: input.workspaceId,
        captureId: owner.captureId,
        state: 'finished',
      },
      owner.call
    );
    facts = owner.current();
  } else {
    // A terminal retry inspects the existing seal; it never republishes a historical marker.
    const metadata = await readWorkspaceSnapshotMetadata({
      ...policy.verification,
      dataRoot: policy.dataRoot,
      workspaceId: input.workspaceId,
      backupId: owner.captureId,
    });
    facts = assertSource();
    if (metadata.manifestDigest !== verified.report.manifestDigest)
      refuseRecovery('request-conflict');
    syncCanonicalTree(owner.generation);
  }
  facts = assertSource();
  if (facts.capture.state !== 'finished') refuseRecovery('recovery-required');
  const report: WorkspaceRecoveryCliReport = {
    ...recoveryReport('finish', move ? 'moved-out' : 'sealed', verified.report),
    selection: input.selection,
    currentRevision: facts.revision,
    nextAction: move ? 'reactivate' : 'none',
  };
  if (facts.owned)
    await owner.publishCore('source-finish', { ...facts.owned.proof, result: report });
  return report;
}

/** Closes the exact publication right before retiring its seal; source bytes and holds survive. */
export async function abandonWorkspaceCaptureAtCore(
  policy: ReturnType<typeof workspaceSnapshotOperationPolicy>,
  input: WorkspaceRecoverySelectedInput,
  freeze: WorkspaceFrozenAdmission
): Promise<WorkspaceRecoveryCliReport> {
  const owner = sourceCaptureOwner(policy, input, freeze);
  let facts = owner.current();
  if (facts.movedOut) refuseRecovery('workspace-moved-out');
  if (facts.capture.state === 'finished' || facts.owned?.state === 'finished')
    refuseRecovery('request-conflict');
  await owner.client.open(owner.call.binding.command, owner.call);
  facts = owner.current();
  if (facts.movedOut || facts.capture.state === 'finished') refuseRecovery('request-conflict');
  await owner.client.recoveryCapture(
    owner.call.binding.command.database,
    {
      workspaceId: input.workspaceId,
      captureId: owner.captureId,
      state: 'abandoned',
    },
    owner.call
  );
  facts = owner.current();
  if (facts.capture.state !== 'abandoned' || facts.movedOut) refuseRecovery('recovery-required');
  const report: WorkspaceRecoveryCliReport = {
    command: 'abandon',
    disposition: 'abandoned',
    workspaceId: input.workspaceId,
    selection: input.selection,
    currentRevision: facts.revision,
    ...(facts.owned ? { capture: facts.owned.proof.capture } : {}),
    droppedSourceMemberIds: [],
    restrictedRecovery: false,
    nextAction: 'none',
  };
  if (facts.owned) {
    await owner.publishCore('source-abandon-preseal', {
      ...facts.owned.proof,
      result: { ...report, disposition: 'quarantined', nextAction: 'abandon' },
    });
  }
  if (existsSync(owner.generation)) {
    assertCanonicalDirectory(owner.generation);
    await removeDurableFile({ destinationPath: join(owner.generation, 'seal.json') });
  }
  facts = owner.current();
  if (facts.capture.state !== 'abandoned' || facts.movedOut) refuseRecovery('recovery-required');
  if (facts.owned)
    await owner.publishCore('source-abandon-final', { ...facts.owned.proof, result: report });
  return report;
}
