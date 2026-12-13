import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { WorkspaceMoveW1ReceiptSchema } from '@openkit/app-api-schemas';
import { allocateEntityId, isEntityId } from '@openkit/protocol';
import { RELEASE_IDENTITY_PATH, readReleaseIdentity } from '../diagnostics/release-identity.js';
import { ConvergenceRemovedError } from '../operation-error-core.js';
import { configuredFileStorageAdmission } from './configured-file-admission.js';
import type { WorkspaceBackupReport, WorkspaceBackupSource } from './workspace-backup.js';
import {
  createWorkspaceBackup,
  readWorkspaceBackupManifest,
  stageWorkspaceBackup,
  WORKSPACE_BACKUP_POLICY,
} from './workspace-backup.js';
import { readWorkspaceLifecycleReceipt } from './workspace-lifecycle.js';
import { inspectWorkspaceRecovery } from './workspace-move.js';
import type { WorkspaceMoveMemberMapping } from './workspace-move-mapping.js';
import { type MoveTarget, type MoveW1Receipt, movePublicKeyPin } from './workspace-move-receipt.js';
import { WorkspaceRecoveryError } from './workspace-recovery-error.js';
import { recoveryReport, refuseRecovery, withRecoveryRoot } from './workspace-recovery-journal.js';
import {
  abandonWorkspaceRecoveryAtCore,
  finishWorkspaceRecoveryAtCore,
  moveInWorkspaceBackup,
  parseRestoreReceipt,
  readSignedMoveW1Receipt,
  restoreArchivedWorkspace,
  restoreRequestHash,
} from './workspace-restore.js';

/** Selects existing capture or admission ownership; this is not a new command journal. */
export type WorkspaceRecoverySelection =
  | { readonly kind: 'capture'; readonly backupId: string }
  | { readonly kind: 'admission'; readonly requestId: string };

/** Parsed operator input; release, feature and database-format policy is never a CLI override. */
export type WorkspaceRecoveryCliArgs =
  | {
      readonly command: 'capture';
      readonly source: WorkspaceBackupSource;
      readonly workspaceId: string;
      readonly expectedSourceDeploymentId: string;
      readonly bundleRoot: string;
      readonly backupId?: string;
      readonly purpose: 'backup' | 'move';
    }
  | { readonly command: 'verify'; readonly bundleRoot: string }
  | {
      readonly command: 'restore';
      readonly dataRoot: string;
      readonly bundleRoot: string;
      readonly workspaceId: string;
      readonly requestId: string;
      readonly acknowledgeLostSafety: boolean;
    }
  | {
      readonly command: 'move-out';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly backupId: string;
      readonly bundleRoot: string;
      readonly expectedRevision: number;
    }
  | {
      readonly command: 'move-in';
      readonly dataRoot: string;
      readonly bundleRoot: string;
      readonly requestId: string;
      readonly targetOwnerId: string;
      readonly memberMappings: readonly WorkspaceMoveMemberMapping[];
      readonly receiptSigningKey?: string;
    }
  | {
      readonly command: 'finish';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly selection: WorkspaceRecoverySelection;
      readonly target?: Omit<MoveTarget, 'publicKey'> & { readonly publicKeyFile: string };
      readonly targetReceiptFile?: string;
    }
  | {
      readonly command: 'inspect' | 'abandon';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly selection: WorkspaceRecoverySelection;
    }
  | {
      readonly command: 'reactivate';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly backupId: string;
      readonly expectedRevision: number;
      /** Operator acknowledgement, not a machine proof about the remote deployment. */
      readonly acknowledgeTargetFenced: boolean;
      /** Covers every transferable copy, not only the command's local candidate. */
      readonly acknowledgeCopiesRetired: boolean;
    };

/** Path-free output; optional capture facts are absent until a complete manifest exists. */
export interface WorkspaceRecoveryCliReport {
  readonly command: WorkspaceRecoveryCliArgs['command'];
  readonly disposition:
    | 'sealed'
    | 'prepared'
    | 'verified'
    | 'restored'
    | 'moved-out'
    | 'imported'
    | 'reactivated'
    | 'abandoned'
    | 'pending'
    | 'quarantined';
  readonly workspaceId: string;
  /** Current source/target revision when the command reads or commits lifecycle authority. */
  readonly currentRevision?: number | undefined;
  readonly selection?: WorkspaceRecoverySelection | undefined;
  readonly moveTarget?: MoveTarget | undefined;
  readonly targetW1Receipt?: MoveW1Receipt | undefined;
  readonly capture?: WorkspaceBackupReport | undefined;
  readonly droppedSourceMemberIds: readonly string[];
  readonly restrictedRecovery:
    | false
    | {
        readonly backupId: string;
        readonly captureStartedAt: string;
        readonly lossDetectedAt: string;
      };
  readonly nextAction: 'none' | 'inspect' | 'finish' | 'abandon' | 'reactivate';
}

/** Reactivation of Deleted Workspaces stays removed because Deleted is terminal in frozen v3.1. */
const REMOVED_RECOVERY_COMMANDS: ReadonlySet<string> = new Set(['reactivate']);

/** Refuses the closed grammar without opening any selected storage path. */
function invalid(): never {
  throw new WorkspaceRecoveryError('invalid-arguments', 'Invalid Workspace recovery arguments.');
}

/** Parses all offline verbs; a selector never supplies runtime policy or an implicit identity mapping. */
export function parseWorkspaceRecoveryArgs(argv: readonly string[]): WorkspaceRecoveryCliArgs {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  const command = args[0];
  const common = ['data-root', 'workspace-id'];
  const grammar: Record<string, readonly string[]> = {
    capture: [
      'source-data-root',
      'source-backup-root',
      'workspace-id',
      'expected-source-deployment-id',
      'bundle-root',
      'backup-id',
      'purpose',
    ],
    verify: ['bundle-root'],
    inspect: [...common, 'backup-id', 'request-id'],
    restore: [...common, 'bundle-root', 'request-id', 'acknowledge-lost-safety'],
    'move-in': [
      'data-root',
      'bundle-root',
      'request-id',
      'target-owner-id',
      'member-map',
      'receipt-signing-key',
    ],
    finish: [
      ...common,
      'backup-id',
      'request-id',
      'target-deployment-id',
      'target-request-id',
      'target-public-key',
      'target-w1-receipt',
    ],
    abandon: [...common, 'backup-id', 'request-id'],
  };
  if (command && REMOVED_RECOVERY_COMMANDS.has(command)) throw new ConvergenceRemovedError('B-1');
  if (!command || !Object.hasOwn(grammar, command)) invalid();
  const flags = new Map<string, string[]>();
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!;
    if (!flag.startsWith('--') || !grammar[command]!.includes(flag.slice(2))) invalid();
    const name = flag.slice(2);
    if (flags.has(name) && name !== 'member-map') invalid();
    const value = name.startsWith('acknowledge-') ? 'true' : args[++i];
    if (!value || value.startsWith('--') || !value.trim()) invalid();
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  const text = (name: string) => flags.get(name)?.[0] ?? invalid();
  const entity = (name: string, kind: 'ws' | 'wsbak' | 'dep' | 'usr') => {
    const value = text(name);
    if (!isEntityId(kind, value)) invalid();
    return value;
  };
  const workspace = () => entity('workspace-id', 'ws');
  const scope = () => ({ dataRoot: resolve(text('data-root')), workspaceId: workspace() });
  const backup = () => entity('backup-id', 'wsbak');
  const request = (name = 'request-id') => {
    const value = text(name);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
      invalid();
    return value;
  };
  switch (command) {
    case 'capture': {
      if (flags.has('source-data-root') === flags.has('source-backup-root')) invalid();
      const purpose = text('purpose');
      if (purpose !== 'backup' && purpose !== 'move') invalid();
      return {
        command,
        source: flags.has('source-data-root')
          ? { kind: 'stopped-data-root', dataRoot: text('source-data-root') }
          : { kind: 'data-root-backup', backupRoot: text('source-backup-root') },
        workspaceId: workspace(),
        expectedSourceDeploymentId: entity('expected-source-deployment-id', 'dep'),
        bundleRoot: text('bundle-root'),
        ...(flags.has('backup-id') ? { backupId: backup() } : {}),
        purpose,
      };
    }
    case 'verify':
      return { command, bundleRoot: text('bundle-root') };
    case 'inspect':
    case 'abandon': {
      if (flags.has('backup-id') === flags.has('request-id')) invalid();
      return {
        command,
        ...scope(),
        selection: flags.has('backup-id')
          ? { kind: 'capture', backupId: backup() }
          : { kind: 'admission', requestId: request() },
      };
    }
    case 'finish': {
      if (flags.has('backup-id') === flags.has('request-id')) invalid();
      const hasTarget = ['target-deployment-id', 'target-request-id', 'target-public-key'].some(
        (name) => flags.has(name)
      );
      const hasReceipt = flags.has('target-w1-receipt');
      if ((hasTarget || hasReceipt) && !flags.has('backup-id')) invalid();
      if (hasTarget && hasReceipt) invalid();
      return {
        command,
        ...scope(),
        selection: flags.has('backup-id')
          ? { kind: 'capture', backupId: backup() }
          : { kind: 'admission', requestId: request() },
        ...(hasTarget
          ? {
              target: {
                deploymentId: entity('target-deployment-id', 'dep'),
                requestId: request('target-request-id'),
                publicKeyFile: text('target-public-key'),
              },
            }
          : {}),
        ...(hasReceipt ? { targetReceiptFile: text('target-w1-receipt') } : {}),
      };
    }
    case 'restore':
      return {
        command,
        ...scope(),
        bundleRoot: resolve(text('bundle-root')),
        requestId: request(),
        acknowledgeLostSafety: flags.has('acknowledge-lost-safety'),
      };
    case 'move-in': {
      const mappings: WorkspaceMoveMemberMapping[] = (flags.get('member-map') ?? []).map((raw) => {
        const parts = raw.split('=');
        if (parts.length !== 2 || !isEntityId('usr', parts[0]!) || !isEntityId('usr', parts[1]!))
          invalid();
        return { sourceAccountId: parts[0]!, targetAccountId: parts[1]! };
      });
      return {
        command,
        dataRoot: resolve(text('data-root')),
        bundleRoot: resolve(text('bundle-root')),
        requestId: request(),
        targetOwnerId: entity('target-owner-id', 'usr'),
        memberMappings: mappings,
        ...(flags.has('receipt-signing-key')
          ? { receiptSigningKey: text('receipt-signing-key') }
          : {}),
      };
    }
    default:
      return invalid();
  }
}

/** Accepts only the installed identity file; an untagged image still carries its exact commit. */
function installedRelease(path: string) {
  try {
    const identity = readReleaseIdentity(path);
    if (!identity.sourceCommit) throw new Error();
    return { version: identity.releaseTag ?? 'source', buildId: identity.sourceCommit };
  } catch {
    throw new WorkspaceRecoveryError(
      'release-mismatch',
      'Installed release identity is unavailable.'
    );
  }
}

/**
 * Runs offline Workspace recovery without server composition or a release-identity fallback.
 * @param argv Closed offline command arguments.
 * @param write Receives one path-free JSON success report.
 * @param deps Optional private identity path; the binary uses the installed image path.
 */
export async function runWorkspaceRecoveryCli(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(line),
  deps: { readonly releaseIdentityPath?: string } = {}
): Promise<WorkspaceRecoveryCliReport> {
  const args = parseWorkspaceRecoveryArgs(argv);
  if (args.command === 'inspect') {
    const result = await inspectWorkspaceRecovery(args);
    write(`${JSON.stringify(result)}\n`);
    return result;
  }
  if (args.command === 'abandon') {
    const result = await withRecoveryRoot(args.dataRoot, (coreDb, _admission, _readTask, offline) =>
      abandonWorkspaceRecoveryAtCore(
        { coreDb, dataRoot: args.dataRoot, currentAuthority: offline.assertCurrent, offline },
        { workspaceId: args.workspaceId, selection: args.selection }
      )
    );
    write(`${JSON.stringify(result)}\n`);
    return result as WorkspaceRecoveryCliReport;
  }
  if (args.command === 'finish') {
    const expectedRelease = installedRelease(deps.releaseIdentityPath ?? RELEASE_IDENTITY_PATH);
    const moveTarget = args.target && {
      deploymentId: args.target.deploymentId,
      requestId: args.target.requestId,
      publicKey: movePublicKeyPin(await readFile(args.target.publicKeyFile)),
    };
    const targetW1Receipt =
      args.targetReceiptFile &&
      WorkspaceMoveW1ReceiptSchema.parse(
        JSON.parse(await readFile(args.targetReceiptFile, 'utf8'))
      );
    const result = await withRecoveryRoot(args.dataRoot, (coreDb, admission, _readTask, root) =>
      finishWorkspaceRecoveryAtCore(
        {
          dataRoot: args.dataRoot,
          coreDb,
          currentAuthority: root.assertCurrent,
          verification: {
            ...WORKSPACE_BACKUP_POLICY,
            stagingParent: join(args.dataRoot, 'server', 'backups'),
            admission,
            expectedRelease,
          },
          offlineMove: {
            rootLockId: root.rootLockId,
            assertCurrent: root.assertCurrent,
            readVolumeRefs: () => root.readVolumeRefs(args.workspaceId),
          },
        },
        {
          workspaceId: args.workspaceId,
          selection: args.selection,
          ...(moveTarget ? { moveTarget } : {}),
          ...(targetW1Receipt ? { targetW1Receipt } : {}),
        }
      )
    );
    write(`${JSON.stringify(result)}\n`);
    return result as WorkspaceRecoveryCliReport;
  }
  if (args.command === 'restore') {
    const expectedRelease = installedRelease(deps.releaseIdentityPath ?? RELEASE_IDENTITY_PATH);
    const result = await withRecoveryRoot(
      args.dataRoot,
      async (coreDb, _admission, readTask, root) => {
        let manifest: ReturnType<typeof readWorkspaceBackupManifest>;
        try {
          manifest = readWorkspaceBackupManifest(args.bundleRoot);
        } catch (error) {
          // WM 389: replay an already committed restore after post-commit manifest damage only
          // under current authority and after verifying restore identity and the stored input hash.
          root.assertCurrent();
          const existingReceipt = readWorkspaceLifecycleReceipt(
            { coreDb, workspaceId: args.workspaceId },
            'workspace.backup-restore',
            args.requestId
          );
          if (!existingReceipt) throw error;
          const original = parseRestoreReceipt(existingReceipt);
          if (
            original.command !== 'restore' ||
            original.disposition !== 'restored' ||
            original.workspaceId !== args.workspaceId ||
            !original.capture?.backupId
          )
            refuseRecovery('request-conflict');
          const expectedHash = restoreRequestHash({
            workspaceId: args.workspaceId,
            backupId: original.capture.backupId,
            acknowledgeLostSafety: args.acknowledgeLostSafety,
          });
          try {
            readWorkspaceLifecycleReceipt(
              { coreDb, workspaceId: args.workspaceId },
              'workspace.backup-restore',
              args.requestId,
              expectedHash
            );
          } catch (receiptError) {
            if (
              receiptError instanceof Error &&
              'code' in receiptError &&
              receiptError.code === 'request-conflict'
            )
              refuseRecovery('request-conflict');
            throw receiptError;
          }
          return original;
        }
        return restoreArchivedWorkspace(
          {
            coreDb,
            dataRoot: args.dataRoot,
            sourceBundle: args.bundleRoot,
            currentAuthority: root.assertCurrent,
            readStoppedTaskEvidence: readTask,
            verification: {
              ...WORKSPACE_BACKUP_POLICY,
              stagingParent: join(args.dataRoot, 'server/backups'),
              expectedRelease,
              admission: configuredFileStorageAdmission(args.dataRoot).forPath(args.dataRoot),
            },
          },
          {
            workspaceId: args.workspaceId,
            backupId: manifest.backupId,
            requestId: args.requestId,
            acknowledgeLostSafety: args.acknowledgeLostSafety,
          }
        );
      }
    );
    write(`${JSON.stringify(result)}\n`);
    return result as WorkspaceRecoveryCliReport;
  }
  if (args.command === 'move-in') {
    const expectedRelease = installedRelease(deps.releaseIdentityPath ?? RELEASE_IDENTITY_PATH);
    const result = await moveInWorkspaceBackup({
      dataRoot: args.dataRoot,
      bundleRoot: args.bundleRoot,
      requestId: args.requestId,
      targetOwnerId: args.targetOwnerId,
      memberMappings: args.memberMappings,
      expectedRelease,
      admission: configuredFileStorageAdmission(args.dataRoot).forPath(args.dataRoot),
    });
    const report = args.receiptSigningKey
      ? {
          ...result,
          targetW1Receipt: await readSignedMoveW1Receipt(
            args.dataRoot,
            result.workspaceId,
            args.requestId,
            await readFile(args.receiptSigningKey)
          ),
        }
      : result;
    write(`${JSON.stringify(report)}\n`);
    return report as WorkspaceRecoveryCliReport;
  }
  if (args.command !== 'capture' && args.command !== 'verify') return invalid();
  let temporary: string | undefined;
  try {
    const expectedRelease = installedRelease(deps.releaseIdentityPath ?? RELEASE_IDENTITY_PATH);
    const parent = dirname(args.bundleRoot);
    temporary = mkdtempSync(join(parent, '.workspace-recovery-'));
    const policy = {
      ...WORKSPACE_BACKUP_POLICY,
      bundleRoot: args.bundleRoot,
      stagingParent: temporary,
      expectedRelease,
      admission: configuredFileStorageAdmission(
        args.command === 'capture'
          ? args.source.kind === 'data-root-backup'
            ? args.source.backupRoot
            : args.source.dataRoot
          : parent
      ).forPath(parent),
    };
    let capture: WorkspaceBackupReport;
    let disposition: 'sealed' | 'prepared' | 'verified';
    if (args.command === 'capture') {
      const result = await createWorkspaceBackup({
        ...policy,
        ...args,
        backupId: args.backupId ?? allocateEntityId('wsbak'),
      });
      capture = result.report;
      disposition = result.disposition;
    } else {
      const manifest = readWorkspaceBackupManifest(args.bundleRoot);
      const result = await stageWorkspaceBackup({
        ...policy,
        candidateRoot: join(temporary, 'candidate'),
        expectedWorkspaceId: manifest.workspaceId,
        expectedSourceDeploymentId: manifest.sourceDeploymentId,
        purpose: manifest.purpose,
      });
      capture = result.report;
      disposition = 'verified';
    }
    const report = recoveryReport(args.command, disposition, capture);
    write(`${JSON.stringify(report)}\n`);
    return report;
  } catch (error) {
    if (error instanceof WorkspaceRecoveryError) throw error;
    throw new WorkspaceRecoveryError(
      'invalid-bundle',
      'Workspace recovery refused: invalid-bundle.'
    );
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}
