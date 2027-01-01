import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { PreparedAuditEvent } from '../audit-events.js';
import {
  type ProvedWorkerHolderEnd,
  readWorkerHolderEndProofsOffMain,
  readWorkerReleasesOffMain,
} from '../runtime/execution-turn-storage-ops.js';
import { type CoreStorageClient, getCoreStorageClient } from '../storage/core-write-entry.js';
import type { VaultUseRecord } from './vault-native-codecs.js';
import {
  classifyWorkerEnds,
  commitWorkerEndsOffMain,
  listVaultGrantsOffMain,
  listVaultHomesOffMain,
  openWorkerUsesOffMain,
  ownerDbKey,
  type VaultOwnerScopeTarget,
  workerEndQuery,
} from './vault-storage.js';

export type StopWishProblemLogger = (
  key: string,
  event: string,
  error: unknown,
  facts: Readonly<Record<string, string>>
) => void;

// The measured answer has first call on the result. Do not hold a Host or storage lock during its wait.
// A physical release cannot answer a failed Gateway or holder check in this Core.
const measurements = new WeakMap<
  CoreStorageClient,
  {
    pending: Set<(use: VaultUseRecord) => boolean>;
    incomplete: Set<string>;
    refused: Map<string, PreparedAuditEvent[]>;
    inherited: Map<string, string[] | null>;
  }
>();
function measurementState(dataRoot: string) {
  const client = getCoreStorageClient(dataRoot);
  const current = measurements.get(client) ?? {
    pending: new Set<(use: VaultUseRecord) => boolean>(),
    incomplete: new Set<string>(),
    refused: new Map<string, PreparedAuditEvent[]>(),
    inherited: new Map<string, string[] | null>(),
  };
  measurements.set(client, current);
  return current;
}

// A release can be the first change after restart. Remember what Core found
// before either change. No other User's Audit is needed to make this decision.
export function observeLoginBeforeChange(
  dataRoot: string,
  referenceId: string,
  quarantined: boolean
) {
  const { inherited } = measurementState(dataRoot);
  const resource = `vault-reference:${referenceId}`;
  if (!inherited.has(resource)) inherited.set(resource, quarantined ? [] : null);
}

export function measureWithdrawal(dataRoot: string, resource: string) {
  const current = measurementState(dataRoot);
  const deferred = new Map<string, VaultUseRecord>();
  const matches = (use: VaultUseRecord) => {
    if (
      resource !== `vault-use:${use.useId}` &&
      resource !== `vault-reference:${use.vaultReferenceId}`
    )
      return false;
    deferred.set(use.useId, use);
    return true;
  };
  current.pending.add(matches);
  return {
    get inheritedAttempts() {
      return current.inherited.get(resource) ?? undefined;
    },
    confirmLogin() {
      if (current.inherited.get(resource)) current.inherited.set(resource, null);
    },
    rememberAttempt(id: string) {
      current.inherited.get(resource)?.push(id);
    },
    get pendingLogins() {
      return current.refused.get(resource);
    },
    async finish(
      complete: boolean | undefined,
      answered: PreparedAuditEvent[] | undefined,
      refusedLogin?: PreparedAuditEvent
    ) {
      current.pending.delete(matches);
      if (complete === false) current.incomplete.add(resource);
      if (complete === true) current.incomplete.delete(resource);
      // Only the transition into quarantine adds a decision. Its observation
      // can still be owed after a release and another quarantine.
      if (refusedLogin)
        current.refused.set(resource, [...(current.refused.get(resource) ?? []), refusedLogin]);
      else if (answered && current.refused.get(resource) === answered)
        current.refused.delete(resource);
      if (deferred.size) {
        await settleWorkerUsesOffMain(dataRoot, [...deferred.values()]).catch((error) =>
          logRedactedErrorCause('vault.stop_wish_clear_failed', error)
        );
      }
    },
  };
}

function ownerOf(use: VaultUseRecord): VaultOwnerScopeTarget {
  return { ownerScope: use.ownerScope, workspaceId: use.workspaceId, userId: use.userId };
}

/** The proof map selects work. The owner verifies each end again and commits its due event. */
export async function settleProvedStopWishesOffMain(
  dataRoot: string,
  input: {
    readonly openUses: readonly VaultUseRecord[];
    readonly openSandboxLaunches: ReadonlySet<string>;
    readonly activeStopWaits: ReadonlySet<string>;
    readonly provedEnds: ReadonlyMap<string, ProvedWorkerHolderEnd>;
    readonly logProblem?: StopWishProblemLogger | undefined;
    readonly clearProblem?: ((key: string) => void) | undefined;
    readonly pendingReferences?: ReadonlySet<string>;
  }
): Promise<{
  readonly settledLaunchIds: readonly string[];
  readonly retryPendingLaunchIds: readonly string[];
}> {
  const { openUses, openSandboxLaunches, activeStopWaits, provedEnds } = input;
  const current = measurementState(dataRoot);
  const groups = new Map<string, VaultUseRecord[]>();
  const pending = new Set<string>();
  const settled = new Set<string>();
  const failed = new Set<string>();
  for (const use of openUses) {
    if (
      !use.launchId ||
      openSandboxLaunches.has(use.launchId) ||
      activeStopWaits.has(use.launchId) ||
      !provedEnds.has(use.useId)
    )
      continue;
    // If the last mark needs a refused Login event, its write must not roll
    // back independently proved siblings when the Audit store is still down.
    const blockedUse =
      current.incomplete.has(`vault-use:${use.useId}`) ||
      current.refused.get(`vault-reference:${use.vaultReferenceId}`)
        ? use.useId
        : '';
    const key = `${ownerDbKey(ownerOf(use))}/${use.vaultReferenceId}/${use.consumerWorkspaceId ?? ''}/${blockedUse}`;
    const group = groups.get(key) ?? [];
    group.push(use);
    groups.set(key, group);
  }
  for (const [key, group] of groups) {
    const first = group[0]!;
    const owner = ownerOf(first);
    const reportKey = `stop_wish_clear:${key}`;
    try {
      const wishes = group.filter((use) => use.stopRequestedAt !== null);
      const blocked = new Set(
        wishes.filter((use) => [...current.pending].some((matches) => matches(use)))
      );
      const selected = group.filter((use) => !blocked.has(use));
      // A wait for one credential can also observe the stop of another one.
      // Only the exact pending result holds its marks back.
      const mayReport = !selected.some(
        (use) =>
          input.pendingReferences?.has(use.vaultReferenceId) ||
          current.incomplete.has(`vault-use:${use.useId}`) ||
          current.incomplete.has(`vault-reference:${use.vaultReferenceId}`)
      );
      const pendingLogins = current.refused.get(`vault-reference:${first.vaultReferenceId}`);
      for (const id of await commitWorkerEndsOffMain(
        dataRoot,
        owner,
        selected,
        mayReport,
        pendingLogins
      ))
        settled.add(id);
      for (const use of blocked) failed.add(use.launchId!);
      input.clearProblem?.(reportKey);
    } catch (error) {
      for (const use of group) failed.add(use.launchId!);
      const log =
        input.logProblem ??
        ((_key, event, cause, facts) => logRedactedErrorCause(event, cause, facts));
      log(reportKey, 'vault.stop_wish_clear_failed', error, { ownerScope: owner.ownerScope });
    }
  }
  const launches = new Set<string>();
  for (const use of openUses) {
    if (!use.launchId) continue;
    if (settled.has(use.useId)) launches.add(use.launchId);
    else pending.add(use.launchId);
  }
  return {
    settledLaunchIds: [...launches].filter((id) => !pending.has(id)),
    retryPendingLaunchIds: [...failed],
  };
}

/** A Workspace grant retains its original supplier even after the share ends. */
export async function workspaceWorkerUses(dataRoot: string, workspaceId: string) {
  const owner = { ownerScope: 'workspace', workspaceId } as const;
  const local = await openWorkerUsesOffMain(dataRoot, owner);
  const grants = await listVaultGrantsOffMain(dataRoot, owner, { onlyTarget: true });
  const related = grants.filter((grant) => grant.referenceUserId);
  const users = new Set(related.map((grant) => grant.referenceUserId!));
  const external = async () => {
    const uses: VaultUseRecord[] = [];
    if (!users.size) return uses;
    const homes = await listVaultHomesOffMain(dataRoot, true);
    for (const userId of users) {
      if (!homes.userIds.includes(userId))
        throw new Error('Worker credential owner is unavailable.');
      for (const row of await openWorkerUsesOffMain(dataRoot, { ownerScope: 'user', userId })) {
        if (row.consumerWorkspaceId !== workspaceId) continue;
        if (
          !related.some(
            (grant) =>
              grant.grantId === row.grantId &&
              grant.referenceUserId === userId &&
              grant.shareId === row.shareId &&
              grant.vaultReferenceId === row.vaultReferenceId
          )
        )
          throw new Error('Worker credential grant does not match.');
        uses.push(row);
      }
    }
    return uses;
  };
  return { uses: [...local, ...(await external())], external };
}

/** A proved end still needs its write. A release on a fenced Host leaves the use unknown. */
export async function workerEndBarrier(
  dataRoot: string,
  uses: readonly VaultUseRecord[],
  generation: number | null
) {
  if (!uses.length) return 'clear';
  if (generation === null) return 'unknown';
  const { ends, fenced } = await readWorkerReleasesOffMain(
    dataRoot,
    uses.map((use) => workerEndQuery(use, generation))
  );
  return classifyWorkerEnds(uses, { ends, fenced });
}

export async function settleWorkerUsesOffMain(dataRoot: string, uses: readonly VaultUseRecord[]) {
  if (!uses.length) return;
  const provedEnds = await readWorkerHolderEndProofsOffMain(
    dataRoot,
    uses.map((use) => workerEndQuery(use))
  );
  return settleProvedStopWishesOffMain(dataRoot, {
    openUses: uses,
    openSandboxLaunches: new Set(),
    activeStopWaits: new Set(),
    provedEnds,
  });
}
