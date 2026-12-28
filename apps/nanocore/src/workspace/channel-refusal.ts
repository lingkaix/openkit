import { isDeepStrictEqual } from 'node:util';
import type { WorkspaceSettingsConfigV2 } from '@openkit/config-schema';
import type { AuditEvent } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  publishAutomaticRestoreNarrowingInTx,
  readConfigHeadInTx,
} from '../config/config-spine-sql.js';
import { OperationError } from '../operation-error-core.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import {
  editWorkspaceSettings,
  readWorkspaceSettings,
  storedChannels,
} from '../storage/workspace-settings-file.js';

type Choice = 'on' | 'off';

/** What Audit says when a person asks to refuse or to allow Channels, before the settings change. */
export const channelsRequested = (choice: Choice) =>
  `Workspace update requested: ${choice === 'off' ? 'refuse' : 'allow'} Channels.`;

/** What Audit says once the settings hold the choice. */
export const channelsSettled = (choice: Choice) =>
  `Workspace settings synchronized. Channels are ${choice === 'off' ? 'refused' : 'allowed'}.`;

/**
 * Coordinates live-only Channel refusal holds and shutdown fencing per Data Root (S2 §4.8, R1 #1).
 *
 * Enforces the R1 verdict requirement: during shutdown/cutover, fence new `workspace.update`
 * requests and drain admitted updates before the final comparison while any live-only refusal
 * block is still observable, preventing loss of a refusal that arrives during shutdown.
 */
export class ChannelRefusalShutdownFence {
  private fenced = false;
  private admittedCount = 0;
  private drainResolvers: Array<() => void> = [];
  private readonly liveOnlyRefusalWorkspaces = new Set<string>();

  public isFenced(): boolean {
    return this.fenced;
  }

  /**
   * Admits one `workspace.update` call into the live window or refuses it if shutdown fencing
   * has started. The returned disposer MUST run in a `finally` block.
   */
  public enterAdmittedUpdate(workspaceId: string): () => void {
    if (this.fenced) {
      throw new OperationError(
        'service_unavailable',
        `Workspace update for ${workspaceId} refused: Core is fencing updates for shutdown.`,
        503
      );
    }
    this.admittedCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.admittedCount = Math.max(0, this.admittedCount - 1);
      if (this.admittedCount === 0 && this.drainResolvers.length > 0) {
        const resolvers = this.drainResolvers;
        this.drainResolvers = [];
        for (const resolve of resolvers) resolve();
      }
    };
  }

  /** Records a live-only Channel refusal block immediately upon admission of `channels: 'off'`. */
  public recordLiveOnlyRefusal(workspaceId: string): void {
    this.liveOnlyRefusalWorkspaces.add(workspaceId);
  }

  /** Clears the live-only marker once durable W Audit proof of the refusal (or settlement) commits. */
  public markDurableRefusalRecorded(workspaceId: string): void {
    this.liveOnlyRefusalWorkspaces.delete(workspaceId);
  }

  /** Returns whether `workspaceId` currently has a live-only refusal without confirmed durable proof. */
  public hasLiveOnlyRefusal(workspaceId: string): boolean {
    return this.liveOnlyRefusalWorkspaces.has(workspaceId);
  }

  /** Snapshot of all Workspaces currently holding a live-only refusal block. */
  public listLiveOnlyRefusals(): readonly string[] {
    return [...this.liveOnlyRefusalWorkspaces].sort();
  }

  /**
   * Fences new `workspace.update` requests, drains all admitted updates to completion, and returns
   * the observable set of live-only Channel refusal holds before final shutdown/cutover comparison.
   */
  public async fenceAndDrainForShutdown(): Promise<{
    readonly fenced: true;
    readonly liveOnlyRefusals: readonly string[];
  }> {
    this.fenced = true;
    if (this.admittedCount > 0) {
      await new Promise<void>((resolve) => {
        this.drainResolvers.push(resolve);
      });
    }
    return {
      fenced: true,
      liveOnlyRefusals: this.listLiveOnlyRefusals(),
    };
  }

  /** Resets fence state (for isolated test harnesses after shutdown completes). */
  public resetForTest(): void {
    this.fenced = false;
    this.admittedCount = 0;
    this.drainResolvers = [];
    this.liveOnlyRefusalWorkspaces.clear();
  }
}

const shutdownFencesByRoot = new Map<string, ChannelRefusalShutdownFence>();

/** Returns the single `ChannelRefusalShutdownFence` owning a Data Root process instance. */
export function getChannelRefusalShutdownFence(dataRoot: string): ChannelRefusalShutdownFence {
  let fence = shutdownFencesByRoot.get(dataRoot);
  if (!fence) {
    fence = new ChannelRefusalShutdownFence();
    shutdownFencesByRoot.set(dataRoot, fence);
  }
  return fence;
}

/**
 * Whether a person asked to refuse Channels and nothing proves that the settings took it over. A
 * later choice that the settings did take over answers it. Every update has its own revision, and
 * its completion names the same one.
 */
export function hasOpenChannelRefusal(
  tx: StorageReadTx | ConfigSqlHandle,
  workspaceId: string
): boolean {
  return Boolean(
    tx.get(
      `SELECT 1 FROM audit_events
       WHERE workspace_id = ? AND action = 'workspace.update' AND summary = ?
         AND resource_revision > (
           SELECT COALESCE(MAX(resource_revision), 0) FROM audit_events
           WHERE workspace_id = ? AND action = 'workspace.update.completed' AND summary IN (?, ?))
       LIMIT 1`,
      workspaceId,
      channelsRequested('off'),
      workspaceId,
      channelsSettled('on'),
      channelsSettled('off')
    )
  );
}

/**
 * Evaluates whether any Channel admission or pending release for `workspaceId` MUST be blocked
 * (S2 §4.8, R1 #1): checks live block, SQLite `workspace.settings` head, and ordered Audit refusal
 * evidence. Missing or unreadable proof fails closed (returns blocked).
 */
export function isChannelReleaseBlockedInSql(args: {
  readonly tx: ConfigSqlHandle;
  readonly workspaceId: string;
  readonly liveBlocked: boolean;
  readonly hasLiveOnlyRefusal?: boolean | undefined;
}): { readonly blocked: boolean; readonly reason: string | null } {
  if (args.liveBlocked || args.hasLiveOnlyRefusal) {
    return { blocked: true, reason: 'live_channel_refusal_block' };
  }
  try {
    const head = readConfigHeadInTx(args.tx, workspaceSettingsKindDescriptor, {
      scopeKind: 'workspace',
      ownerId: args.workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    });
    if (!head || head.removed || !head.document) {
      return { blocked: true, reason: 'missing_workspace_settings' };
    }
    if (head.document.channels === 'off') {
      return { blocked: true, reason: 'workspace_settings_channels_off' };
    }
    if (hasOpenChannelRefusal(args.tx, args.workspaceId)) {
      return { blocked: true, reason: 'open_channel_refusal_audit' };
    }
    return { blocked: false, reason: null };
  } catch {
    return { blocked: true, reason: 'unreadable_channel_refusal_proof' };
  }
}

/**
 * Restoring one Workspace leaves its connections in place, so a present refusal stays (A-STO-124).
 * Legacy file-backed signature preserved for callers until Wave 2 cutover.
 */
export function keepChannelRefusal(
  restored: {
    readonly tx: StorageWriteTx;
    /** The private copy of the Workspace that the restore builds. */
    readonly root: string;
    readonly workspaceId: string;
    readonly actor: NonNullable<AuditEvent['actor']>;
    readonly requestId: string;
    readonly now: Date;
  },
  replaced: {
    /** The present Workspace. */
    readonly root: string;
    /** Whether an attempt to refuse Channels there has no known end, or nobody can tell. */
    readonly hasOpenRefusal: boolean;
  }
): void {
  const { tx, root, workspaceId, actor, requestId, now } = restored;
  const isRefused =
    replaced.hasOpenRefusal ||
    storedChannels(replaced.root) !== 'on' ||
    hasOpenChannelRefusal(tx, workspaceId);
  if (!isRefused) return;
  if (!editWorkspaceSettings(readWorkspaceSettings(root), { channels: 'off' })) return;
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      workspaceId,
      action: 'workspace.channels.keep-refusal',
      category: 'command',
      actor,
      requestId,
      outcome: 'succeeded',
      resource: `workspace:${workspaceId}`,
      severity: 'info',
      now,
      summary:
        'The backup allowed Channels. The restored Workspace refuses them, because the replaced one or the backup held a refusal or an unfinished request for one, or the replaced one could not be read.',
    })
  );
}

/**
 * Reads the replaced Workspace's current Channel setting directly from its SQLite
 * `workspace.settings/default` head. Fails closed to `'unreadable'` when the replaced database,
 * head, or body is absent, removed, or unreadable so single-Workspace restore preserves refusal
 * conservatively (A-STO-124, R1 #1).
 */
export function readReplacedWorkspaceChannelsStateInSql(
  tx: StorageReadTx | ConfigSqlHandle | null,
  workspaceId: string
): 'on' | 'off' | 'unreadable' {
  if (!tx) return 'unreadable';
  const readSql: ConfigSqlHandle =
    'run' in tx
      ? tx
      : {
          get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            tx.get<T>(sql, ...params),
          all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            tx.all<T>(sql, ...params),
          run: () => {
            throw new OperationError('invalid_request', 'Channel state read is read-only.', 400);
          },
        };
  try {
    const head = readConfigHeadInTx(readSql, workspaceSettingsKindDescriptor, {
      scopeKind: 'workspace',
      ownerId: workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    });
    if (!head || head.removed || !head.document) return 'unreadable';
    return head.document.channels === 'off' ? 'off' : 'on';
  } catch {
    return 'unreadable';
  }
}

/** System actor owning mandatory restore-time Channel refusal preservation (`SUP-RESTORE-NO-DECISION-1228`). */
export const WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR = {
  kind: 'system',
  id: 'workspace-restore',
  responsibleUserId: null,
} as const;

/**
 * S2 SQLite single-Workspace restore Channel refusal preservation (`A-STO-124`, R1 #1,
 * `SUP-RESTORE-DECISION-VIA-AUDIT-1228`, decision logs 8999/9003).
 *
 * Keeps a refusal from either side (open refusal in either history, live block, missing or
 * unreadable current settings or refusal evidence). When the backup allowed Channels, publishes
 * `channels: 'off'` into staged W SQLite through `publishAutomaticRestoreNarrowingInTx` with a
 * same-transaction system `workspace.channels.keep-refusal` Audit event and `config_revisions.decision_id = NULL`
 * (linking any genuine initiating restore decision ONLY through the bound Audit row) without
 * mutating the backup or its historical revisions.
 */
export function keepChannelRefusalInSql(args: {
  readonly stagedTx: ConfigSqlHandle;
  readonly workspaceId: string;
  readonly targetGeneration: string;
  readonly actor: NonNullable<AuditEvent['actor']>;
  readonly requestId: string;
  readonly decisionId?: string | null | undefined;
  readonly auditEventId: string;
  readonly publishedAt: string;
  readonly replacedState: {
    readonly channels: 'on' | 'off' | 'unreadable';
    readonly hasOpenRefusal: boolean;
    readonly liveBlocked: boolean;
  };
  readonly onRecordKeepRefusalAudit?: () => void;
}): { readonly addedRefusal: boolean; readonly revisionId: string | null } {
  const backupOpenRefusal = (() => {
    try {
      return hasOpenChannelRefusal(args.stagedTx, args.workspaceId);
    } catch {
      return true;
    }
  })();

  const stagedHead = readConfigHeadInTx(args.stagedTx, workspaceSettingsKindDescriptor, {
    scopeKind: 'workspace',
    ownerId: args.workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  });
  if (!stagedHead || !stagedHead.document) {
    throw new OperationError(
      'recovery_required',
      `Staged Workspace ${args.workspaceId} is missing workspace.settings head during restore.`,
      503
    );
  }

  const mustRefuse =
    args.replacedState.liveBlocked ||
    args.replacedState.hasOpenRefusal ||
    args.replacedState.channels !== 'on' ||
    backupOpenRefusal ||
    stagedHead.document.channels === 'off';

  if (!mustRefuse || stagedHead.document.channels === 'off') {
    return { addedRefusal: false, revisionId: null };
  }

  const nextDoc: WorkspaceSettingsConfigV2 = {
    ...stagedHead.document,
    channels: 'off',
  };
  args.onRecordKeepRefusalAudit?.();
  const published = publishAutomaticRestoreNarrowingInTx(
    args.stagedTx,
    workspaceSettingsKindDescriptor,
    {
      key: {
        scopeKind: 'workspace',
        ownerId: args.workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      },
      restoreEffect: 'workspace-channel-refusal',
      expectedRevisionId: stagedHead.revisionId,
      document: nextDoc,
      systemActor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
      restoreCause: `Automatic single-Workspace restore preserved Channel refusal (A-STO-124, requested by ${args.actor.kind}:${args.actor.id}, request ${args.requestId}).`,
      restoreRequestId: args.requestId,
      initiatingDecisionId: args.decisionId ?? null,
      auditEventId: args.auditEventId,
      publishedAt: args.publishedAt,
      targetGeneration: args.targetGeneration,
      requestKey: `${args.requestId}:keep-channel-refusal`,
      inputHash: policyDigest([
        'openkit.workspace.keep-channel-refusal.v1',
        args.workspaceId,
        args.targetGeneration,
        stagedHead.revisionId,
      ]),
      verifyNarrowing: (previous, next) => {
        if (previous.channels === 'off' || next.channels !== 'off') {
          throw new OperationError(
            'forbidden',
            'Channel refusal preservation must narrow channels to "off".',
            403
          );
        }
        if (!isDeepStrictEqual({ ...previous, channels: 'off' }, next)) {
          throw new OperationError(
            'forbidden',
            'Channel refusal preservation may not alter unrelated Workspace settings.',
            403
          );
        }
      },
    }
  );

  return { addedRefusal: true, revisionId: published.revision.revisionId };
}
