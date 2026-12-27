import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { ProvedWorkerHolderEnd } from '../runtime/execution-turn-storage-ops.js';
import { recordVaultAuditEvent } from './vault-admin-audit-events.js';
import type { VaultUseRecord } from './vault-native-codecs.js';
import {
  clearStopRequestedUsesOffMain,
  type EndedStopWishUseSummary,
  findVaultReferenceOffMain,
  listOpenStopRequestedUsesOffMain,
  type UnreadStopWishStore,
  type VaultOwnerScopeTarget,
} from './vault-storage.js';

const WITHDRAWAL_SYSTEM_ACTOR = {
  kind: 'system',
  id: 'vault.credential-withdrawal',
  responsibleUserId: null,
} as const;

export type StopWishProblemLogger = (
  key: string,
  event: string,
  error: unknown,
  facts: Readonly<Record<string, string>>
) => void;

/**
 * Settles durable emergency stop wishes (`stop_requested_at IS NOT NULL AND holder_ended_at IS NULL`)
 * ONLY for launches that both have no open execution Sandbox AND have a positive retained end proof
 * (`release` or `later-epoch`) in `provedEnds`:
 * 1. Records `holder_ended_at` + the exact positive proof while preserving `stop_requested_at`.
 * 2. When `emitDelayedAudit` is true and a reference has zero remaining open stop wishes in the
 *    databases where it can be used, writes the follow-up `vault.holders-stopped` Audit event
 *    with counts only and no Thread names (marking list incomplete if a relevant store could not
 *    be read, and ignoring unrelated damaged Workspaces).
 */
export async function settleProvedStopWishesOffMain(
  dataRoot: string,
  input: {
    readonly openUses: readonly VaultUseRecord[];
    readonly openSandboxLaunches: ReadonlySet<string>;
    readonly activeStopWaits: ReadonlySet<string>;
    readonly provedEnds: ReadonlyMap<string, ProvedWorkerHolderEnd>;
    readonly emitDelayedAudit: boolean;
    readonly logProblem?: StopWishProblemLogger | undefined;
    readonly clearProblem?: ((key: string) => void) | undefined;
  }
): Promise<{
  readonly settledLaunchIds: readonly string[];
  readonly retryPendingLaunchIds: readonly string[];
}> {
  const { openUses, openSandboxLaunches, activeStopWaits, provedEnds, emitDelayedAudit } = input;
  const reportProblem: StopWishProblemLogger =
    input.logProblem ?? ((_key, event, error, facts) => logRedactedErrorCause(event, error, facts));
  const clearProblem = input.clearProblem ?? (() => {});

  const settledPairs: Array<{
    readonly use: VaultUseRecord;
    readonly end: ProvedWorkerHolderEnd;
  }> = [];
  for (const use of openUses) {
    if (use.launchId === null) continue;
    if (openSandboxLaunches.has(use.launchId) || activeStopWaits.has(use.launchId)) continue;
    const end =
      use.holderPlace?.kind === 'worker'
        ? provedEnds.get(use.useId)
        : (provedEnds.get(use.useId) ?? provedEnds.get(use.launchId));
    if (!end) continue;
    settledPairs.push({ use, end });
  }
  if (settledPairs.length === 0) return { settledLaunchIds: [], retryPendingLaunchIds: [] };

  // 1. Group settled uses by (owning DB, positive proof, endedAt) and record holder end per exact
  //    proved `use_id` without clearing `stop_requested_at`.
  const byOwnerAndProof = new Map<
    string,
    {
      readonly ownerKey: string;
      readonly owner: VaultOwnerScopeTarget;
      readonly proof: 'release' | 'later-epoch';
      readonly endedAt: string;
      readonly uses: VaultUseRecord[];
      readonly useIds: Set<string>;
      readonly launchIds: Set<string>;
    }
  >();
  for (const { use, end } of settledPairs) {
    if (!use.launchId) continue;
    let owner: VaultOwnerScopeTarget;
    let ownerKey: string;
    if (use.ownerScope === 'workspace' && use.workspaceId) {
      owner = { ownerScope: 'workspace', workspaceId: use.workspaceId };
      ownerKey = `workspace:${use.workspaceId}`;
    } else if (use.ownerScope === 'user' && use.userId) {
      owner = { ownerScope: 'user', userId: use.userId };
      ownerKey = `user:${use.userId}`;
    } else {
      owner = { ownerScope: 'server' };
      ownerKey = 'server';
    }
    const groupKey = `${ownerKey}\0${end.proof}\0${end.endedAt}`;
    let entry = byOwnerAndProof.get(groupKey);
    if (!entry) {
      entry = {
        ownerKey,
        owner,
        proof: end.proof,
        endedAt: end.endedAt,
        uses: [],
        useIds: new Set<string>(),
        launchIds: new Set<string>(),
      };
      byOwnerAndProof.set(groupKey, entry);
    }
    entry.uses.push(use);
    entry.useIds.add(use.useId);
    entry.launchIds.add(use.launchId);
  }

  const endedStopWishUses: EndedStopWishUseSummary[] = [];
  const settledUseIds = new Set<string>();
  const candidateSettledLaunchIds = new Set<string>();
  const failedClearLaunches = new Set<string>();

  for (const {
    ownerKey,
    owner,
    proof,
    endedAt,
    uses,
    useIds,
    launchIds,
  } of byOwnerAndProof.values()) {
    const problemKey = `stop_wish_clear:${ownerKey}`;
    try {
      const { clearedCount } = await clearStopRequestedUsesOffMain(dataRoot, owner, [...useIds], {
        endedAt,
        proof: { kind: proof },
      });
      clearProblem(problemKey);
      if (clearedCount === 0) continue;
      for (const use of uses) {
        if (!use.launchId) continue;
        settledUseIds.add(use.useId);
        candidateSettledLaunchIds.add(use.launchId);
        endedStopWishUses.push({
          useId: use.useId,
          vaultReferenceId: use.vaultReferenceId,
          ownerScope: owner.ownerScope,
          workspaceId: owner.workspaceId ?? null,
          userId: owner.userId ?? null,
          launchId: use.launchId,
        });
      }
    } catch (error) {
      for (const launchId of launchIds) failedClearLaunches.add(launchId);
      reportProblem(problemKey, 'vault.stop_wish_clear_failed', error, {
        ownerScope: owner.ownerScope,
      });
    }
  }

  // Only mark a launch fully settled when none of its open stop-wish uses remain unsettled.
  const launchesWithUnsettledUses = new Set<string>();
  for (const use of openUses) {
    if (use.launchId !== null && !settledUseIds.has(use.useId)) {
      launchesWithUnsettledUses.add(use.launchId);
    }
  }
  const settledLaunchIds = [...candidateSettledLaunchIds].filter(
    (launchId) => !launchesWithUnsettledUses.has(launchId)
  );

  // 2. Emit follow-up `vault.holders-stopped` Audit event once all holders of a reference are gone.
  if (emitDelayedAudit && endedStopWishUses.length > 0) {
    const stillOpenRefIds = new Set<string>();
    for (const use of openUses) {
      if (!settledUseIds.has(use.useId)) {
        stillOpenRefIds.add(use.vaultReferenceId);
      }
    }
    await emitDelayedHoldersStoppedAuditOffMain(dataRoot, {
      endedStopWishUses,
      stillOpenReferenceIds: stillOpenRefIds,
    });
  }

  return {
    settledLaunchIds,
    retryPendingLaunchIds: [...failedClearLaunches],
  };
}

/**
 * Writes the delayed `vault.holders-stopped` Audit event once every open stop-wish holder
 * of a reference has a proved end (`holder_ended_at IS NOT NULL`), ignoring unrelated
 * unreadable Workspaces.
 */
export async function emitDelayedHoldersStoppedAuditOffMain(
  dataRoot: string,
  input: {
    readonly endedStopWishUses: readonly EndedStopWishUseSummary[];
    readonly stillOpenReferenceIds?: ReadonlySet<string> | undefined;
  }
): Promise<void> {
  if (input.endedStopWishUses.length === 0) return;

  const clearedByRef = new Map<
    string,
    {
      readonly workspaceId: string | null;
      readonly useIds: Set<string>;
      readonly holderKeys: Set<string>;
    }
  >();
  for (const use of input.endedStopWishUses) {
    let group = clearedByRef.get(use.vaultReferenceId);
    if (!group) {
      group = {
        workspaceId: use.workspaceId,
        useIds: new Set<string>(),
        holderKeys: new Set<string>(),
      };
      clearedByRef.set(use.vaultReferenceId, group);
    }
    group.useIds.add(use.useId);
    group.holderKeys.add(use.launchId ?? use.useId);
  }

  const remaining: {
    readonly uses: readonly VaultUseRecord[];
    readonly unread: readonly UnreadStopWishStore[];
  } = await listOpenStopRequestedUsesOffMain(dataRoot).catch((error) => ({
    uses: [] as const,
    unread: [{ storeKey: 'workspaces', workspaceId: null, error }] as const,
  }));
  const stillOpenRefIds = new Set<string>(remaining.uses.map((use) => use.vaultReferenceId));
  if (input.stillOpenReferenceIds) {
    for (const refId of input.stillOpenReferenceIds) stillOpenRefIds.add(refId);
  }
  for (const [referenceId, group] of clearedByRef) {
    if (stillOpenRefIds.has(referenceId)) continue;
    const stoppedCount = group.holderKeys.size;
    if (stoppedCount === 0) continue;
    try {
      const reference = await findVaultReferenceOffMain(dataRoot, referenceId);
      const relevantUnread = hasRelevantUnreadStore(
        remaining.unread,
        reference?.ownerScope ?? (group.workspaceId ? 'workspace' : 'server'),
        reference?.workspaceId ?? group.workspaceId
      );
      const summary = relevantUnread
        ? `Credential holders may remain after emergency withdrawal (${stoppedCount} stopped, 0 remaining, holder list incomplete).`
        : `All credential holders stopped (${stoppedCount} stopped, 0 remaining).`;
      const outcome = relevantUnread ? ('unknown' as const) : ('succeeded' as const);
      const severity = relevantUnread ? ('warning' as const) : ('info' as const);
      if (reference?.ownerScope === 'user' && reference.userId) {
        await recordVaultAuditEvent({
          userDb: { scope: 'user', dataRoot, userId: reference.userId },
          actor: WITHDRAWAL_SYSTEM_ACTOR,
          category: 'system',
          action: 'vault.holders-stopped',
          outcome,
          severity,
          resource: `vault-reference:${referenceId}`,
          summary,
        });
      } else if (group.workspaceId) {
        const singleUseId =
          reference?.status === 'active' && group.useIds.size === 1 ? [...group.useIds][0] : null;
        await recordVaultAuditEvent({
          workspaceDb: { dataRoot, workspaceId: group.workspaceId },
          workspaceId: group.workspaceId,
          actor: WITHDRAWAL_SYSTEM_ACTOR,
          category: 'system',
          action: 'vault.holders-stopped',
          outcome,
          severity,
          resource: singleUseId ? `vault-use:${singleUseId}` : `vault-reference:${referenceId}`,
          summary,
        });
      }
    } catch (error) {
      logRedactedErrorCause('vault.delayed_holders_stopped_audit_failed', error, {
        referenceId,
      });
    }
  }
}

function hasRelevantUnreadStore(
  unread: readonly UnreadStopWishStore[],
  ownerScope: 'server' | 'workspace' | 'user',
  workspaceId: string | null
): boolean {
  if (unread.length === 0) return false;
  if (ownerScope === 'workspace' && workspaceId) {
    return unread.some(
      (entry) => entry.storeKey === 'workspaces' || entry.workspaceId === workspaceId
    );
  }
  if (ownerScope === 'user') {
    return unread.some(
      (entry) =>
        entry.storeKey === 'workspaces' ||
        entry.workspaceId !== null ||
        entry.storeKey.startsWith('user:')
    );
  }
  return true;
}
