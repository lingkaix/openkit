import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { VaultUseRecord } from '../storage/vault-native-codecs.js';
import { recordVaultAuditEvent } from './vault-admin-audit-events.js';
import {
  clearStopRequestedUsesOffMain,
  findVaultReferenceOffMain,
  listOpenStopRequestedUsesOffMain,
  recoverRevokedVaultBindingOffMain,
  type UnreadStopWishStore,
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
 * Settles durable emergency stop wishes (`vault_use_records.stop_requested_at`) for launches that
 * no longer have any open execution Sandbox:
 * 1. Closes any unclosed Core injection plan & active receipts left by a crash after
 *    `vault.binding-revoke` marked the wish in Workspace DB.
 * 2. Clears `stop_requested_at = NULL` for those proved-stopped launches.
 * 3. When `emitDelayedAudit` is true and a reference has zero remaining open stop wishes in the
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
    readonly emitDelayedAudit: boolean;
    readonly logProblem?: StopWishProblemLogger | undefined;
    readonly clearProblem?: ((key: string) => void) | undefined;
  }
): Promise<{
  readonly settledLaunchIds: readonly string[];
  readonly retryPendingLaunchIds: readonly string[];
}> {
  const { openUses, openSandboxLaunches, activeStopWaits, emitDelayedAudit } = input;
  const reportProblem: StopWishProblemLogger =
    input.logProblem ?? ((_key, event, error, facts) => logRedactedErrorCause(event, error, facts));
  const clearProblem = input.clearProblem ?? (() => {});

  const settledUses = openUses.filter(
    (use) =>
      use.launchId !== null &&
      !openSandboxLaunches.has(use.launchId) &&
      !activeStopWaits.has(use.launchId)
  );
  if (settledUses.length === 0) return { settledLaunchIds: [], retryPendingLaunchIds: [] };

  // 1. Recover any unclosed Core binding plan & active receipts (including after file replacement).
  // Any launch whose binding recovery fails MUST keep its stop wish open so the next pass retries.
  const planLaunches = new Map<string, { readonly planId: string; readonly launchId: string }>();
  for (const use of settledUses) {
    if (!use.planId || !use.launchId) continue;
    planLaunches.set(`${use.planId}\0${use.launchId}`, {
      planId: use.planId,
      launchId: use.launchId,
    });
  }
  const failedBindingRecoveryLaunches = new Set<string>();
  for (const binding of planLaunches.values()) {
    const problemKey = `stop_wish_binding:${binding.planId}:${binding.launchId}`;
    try {
      await recoverRevokedVaultBindingOffMain(dataRoot, binding);
      clearProblem(problemKey);
    } catch (error) {
      failedBindingRecoveryLaunches.add(binding.launchId);
      reportProblem(problemKey, 'vault.stop_wish_binding_recovery_failed', error, {
        planId: binding.planId,
        launchId: binding.launchId,
      });
    }
  }

  // 2. Group settled launches by owning DB and clear stop_requested_at only for recovered launches.
  const byOwner = new Map<
    string,
    {
      readonly owner: {
        readonly ownerScope: 'server' | 'workspace';
        readonly workspaceId?: string | null;
      };
      readonly uses: VaultUseRecord[];
      readonly launchIds: Set<string>;
    }
  >();
  for (const use of settledUses) {
    if (!use.launchId || failedBindingRecoveryLaunches.has(use.launchId)) continue;
    const key =
      use.ownerScope === 'workspace' && use.workspaceId ? `workspace:${use.workspaceId}` : 'server';
    let entry = byOwner.get(key);
    if (!entry) {
      entry = {
        owner:
          use.ownerScope === 'workspace' && use.workspaceId
            ? { ownerScope: 'workspace', workspaceId: use.workspaceId }
            : { ownerScope: 'server' },
        uses: [],
        launchIds: new Set<string>(),
      };
      byOwner.set(key, entry);
    }
    entry.uses.push(use);
    entry.launchIds.add(use.launchId);
  }

  const clearedByRef = new Map<
    string,
    {
      readonly workspaceId: string | null;
      readonly planIds: Set<string>;
      readonly launchIds: Set<string>;
    }
  >();
  const settledLaunchIds = new Set<string>();
  const failedClearLaunches = new Set<string>();

  for (const [ownerKey, { owner, uses, launchIds }] of byOwner) {
    const problemKey = `stop_wish_clear:${ownerKey}`;
    try {
      const { clearedCount } = await clearStopRequestedUsesOffMain(dataRoot, owner, [...launchIds]);
      clearProblem(problemKey);
      if (clearedCount === 0) continue;
      for (const use of uses) {
        if (!use.launchId) continue;
        settledLaunchIds.add(use.launchId);
        let group = clearedByRef.get(use.vaultReferenceId);
        if (!group) {
          group = {
            workspaceId: owner.workspaceId ?? null,
            planIds: new Set<string>(),
            launchIds: new Set<string>(),
          };
          clearedByRef.set(use.vaultReferenceId, group);
        }
        if (use.planId) group.planIds.add(use.planId);
        group.launchIds.add(use.launchId);
      }
    } catch (error) {
      for (const launchId of launchIds) failedClearLaunches.add(launchId);
      reportProblem(problemKey, 'vault.stop_wish_clear_failed', error, {
        ownerScope: owner.ownerScope,
      });
    }
  }

  // 3. Emit follow-up `vault.holders-stopped` Audit event once all holders of a reference are gone.
  if (emitDelayedAudit && clearedByRef.size > 0) {
    const remaining: {
      readonly uses: readonly VaultUseRecord[];
      readonly unread: readonly UnreadStopWishStore[];
    } = await listOpenStopRequestedUsesOffMain(dataRoot).catch((error) => ({
      uses: [] as const,
      unread: [{ storeKey: 'workspaces', workspaceId: null, error }] as const,
    }));
    const stillOpenRefIds = new Set<string>(remaining.uses.map((use) => use.vaultReferenceId));
    for (const use of openUses) {
      if (use.launchId !== null && openSandboxLaunches.has(use.launchId)) {
        stillOpenRefIds.add(use.vaultReferenceId);
      }
    }
    for (const [referenceId, group] of clearedByRef) {
      if (stillOpenRefIds.has(referenceId)) continue;
      const stoppedCount = group.launchIds.size;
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
          const singlePlanId =
            reference?.status === 'active' && group.planIds.size === 1
              ? [...group.planIds][0]
              : null;
          await recordVaultAuditEvent({
            workspaceDb: { dataRoot, workspaceId: group.workspaceId },
            workspaceId: group.workspaceId,
            actor: WITHDRAWAL_SYSTEM_ACTOR,
            category: 'system',
            action: 'vault.holders-stopped',
            outcome,
            severity,
            resource: singlePlanId
              ? `vault-injection-plan:${singlePlanId}`
              : `vault-reference:${referenceId}`,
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

  const retryPendingLaunchIds = new Set<string>([
    ...failedBindingRecoveryLaunches,
    ...failedClearLaunches,
  ]);
  return {
    settledLaunchIds: [...settledLaunchIds],
    retryPendingLaunchIds: [...retryPendingLaunchIds],
  };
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
    return unread.some((entry) => entry.storeKey === 'workspaces' || entry.workspaceId !== null);
  }
  return true;
}
