import {
  type CredentialHolderProgram,
  type CredentialHolders,
  type CredentialHolderTurn,
  providerRevocationUrlForSecretKind,
  type VaultValueExposure,
  type WithdrawalAffectedBinding,
  type WithdrawalPreviewResponse,
} from '@openkit/app-api-schemas';
import { compareCodeUnits } from '@openkit/protocol';
import { readToolServersOffMain } from '../catalog/supply-storage.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { projectedWorkspaceSettings } from '../config/workspace-config-lookup.js';
import { mayUseThread } from '../history/thread-access.js';
import { getThreadAudience, workspaceHistory } from '../history/work-history.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import { authorizeWorkspace } from '../policy/operation-authorizer.js';
import {
  listOpenExecutionSandboxesOffMain,
  openSandboxLaunchesOf,
} from '../runtime/execution-turn-storage-ops.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import { isHolderEndProofKnown } from './program-place.js';
import type { VaultReferenceRecord, VaultUseRecord } from './vault-native-codecs.js';
import type { VaultHolderReleaseInput } from './vault-port.js';
import {
  findVaultReferenceOffMain,
  getVaultGrantOffMain,
  listVaultGrantsOffMain,
  listVaultHomesOffMain,
  listVaultUseRecordsOffMain,
  type VaultOwnerScopeTarget,
} from './vault-storage.js';

/** Credential target whose current holders or uses are inspected. */
export type CredentialHolderTarget =
  | { readonly useId: string; readonly launchId: string; readonly workspaceId: string }
  | { readonly grantId: string; readonly workspaceId: string }
  | {
      readonly referenceId: string;
      readonly owner: VaultOwnerScopeTarget;
      readonly loginQuarantine?: true;
      readonly share?: { readonly shareId: string; readonly workspaceId: string };
    };

/** Viewer whose Thread read rights decide whether each holder is named or counted in hiddenCount. */
export interface CredentialHolderViewer {
  readonly context: AdmittedOperationContext;
  readonly runtimeConfig: Pick<RuntimeConfigManager, 'current'>;
}

/** Result of inspecting every current holder and mediated user of one credential target. */
export interface CredentialHoldersInspection {
  readonly grantIds: ReadonlySet<string>;
  readonly withValueLaunchIds: ReadonlySet<string>;
  /** Subset of `withValueLaunchIds` currently present in at least one open execution Sandbox. */
  readonly openWithValueLaunchIds: ReadonlySet<string>;
  /** Whether the open execution Sandbox inventory was readable during this inspection. */
  readonly openSandboxesReadable: boolean;
  /** Workspaces that currently have at least one open execution Sandbox. */
  readonly openSandboxWorkspaceIds: ReadonlySet<string>;
  readonly mediatedLaunchIds: ReadonlySet<string>;
  /** Open Core connection programs holding a value of this credential. */
  readonly withValuePrograms: ReadonlyMap<string, CredentialHolderProgram>;
  readonly withValue: VaultValueExposure;
  readonly mediated: CredentialHolders;
  /** Visible value-holder Turns with the launch ID(s) that hold the value for each Turn. */
  readonly withValueTurnLaunches: ReadonlyMap<
    string,
    { readonly turn: CredentialHolderTurn; readonly launchIds: ReadonlySet<string> }
  >;
  /** Internal deduplicated keys for hidden value holders, mapped to their launch ID(s). */
  readonly hiddenWithValueLaunches: ReadonlyMap<string, ReadonlySet<string>>;
  /** Internal deduplicated keys for hidden value holders, used only to compute stopped counts. */
  readonly hiddenWithValueKeys: ReadonlySet<string>;
  readonly gatewayExposure: boolean;
  readonly missingSession: boolean;
  readonly unread: readonly unknown[];
}

const SECRET_FILES_IMPACT_SUMMARY =
  'If OpenKit has not taken the files of these Workers, because it restarted or because the secret stands in one of them, no Worker starts in their directories again and the files there are not published. You then have to make a new Task or Automation.';

const GRANT_FILES_IMPACT_SUMMARY =
  'If OpenKit has not taken the files of these Workers, because it restarted or because the secret stands in one of them, no Worker starts in their directories again and the files there are not published until there is a grant for this secret again.';

const turnKey = (turn: CredentialHolderTurn): string => `${turn.threadId}\0${turn.turnId}`;
const programKey = (program: CredentialHolderProgram): string =>
  `${program.connectionId}\0${program.sessionId ?? ''}`;

const sortTurns = (turns: CredentialHolderTurn[]): CredentialHolderTurn[] =>
  turns.sort(
    (left, right) =>
      compareCodeUnits(left.threadId, right.threadId) || compareCodeUnits(left.turnId, right.turnId)
  );

const sortPrograms = (programs: CredentialHolderProgram[]): CredentialHolderProgram[] =>
  programs.sort(
    (left, right) =>
      compareCodeUnits(left.connectionId, right.connectionId) ||
      compareCodeUnits(left.sessionId ?? '', right.sessionId ?? '')
  );

/**
 * Reads recorded uses and grants for a secret or grant across Core, Workspace, and User databases.
 * Any failure that could hide an open holder is captured in `unread`.
 */
async function readUseOf(
  dataRoot: string,
  credential: Exclude<CredentialHolderTarget, { readonly useId: string }>
) {
  const grantIds = new Set<string>();
  const evidence: VaultUseRecord[] = [];
  const unread: unknown[] = [];
  const unreadWorkspaceIds = new Set<string>();
  const isGrant = 'grantId' in credential;
  const share = 'referenceId' in credential ? credential.share : undefined;
  if (isGrant) grantIds.add(credential.grantId);

  const readFrom = async (owner: VaultOwnerScopeTarget) => {
    const reads = await Promise.allSettled([
      (async () => {
        const filter = isGrant
          ? { grantId: credential.grantId }
          : { vaultReferenceId: credential.referenceId };
        const rows = await listVaultUseRecordsOffMain(dataRoot, owner, filter);
        for (const use of rows) {
          if (share && use.shareId !== share.shareId) continue;
          evidence.push(use);
          // A use names its grant even when the grant list itself cannot be read.
          if (use.grantId) grantIds.add(use.grantId);
        }
      })(),
      (async () => {
        if (isGrant) return;
        const filter = { vaultReferenceId: credential.referenceId };
        for (const grant of await listVaultGrantsOffMain(dataRoot, owner, filter))
          if (!share || grant.shareId === share.shareId) grantIds.add(grant.grantId);
      })(),
    ]);
    return reads.flatMap((read) => (read.status === 'rejected' ? [read.reason] : []));
  };

  try {
    if (!share) unread.push(...(await readFrom({ ownerScope: 'server' })));
    let workspaceIds: readonly (string | null | undefined)[];
    let userIdToRead: string | null = null;
    if (isGrant) {
      workspaceIds = [credential.workspaceId];
      const grant = await getVaultGrantOffMain(
        dataRoot,
        { ownerScope: 'workspace', workspaceId: credential.workspaceId },
        credential.grantId
      ).catch(() => null);
      if (grant) {
        const ref = await findVaultReferenceOffMain(dataRoot, grant.vaultReferenceId).catch(
          () => null
        );
        if (ref?.ownerScope === 'user' && ref.userId) userIdToRead = ref.userId;
      }
    } else if (credential.owner.ownerScope === 'user') {
      userIdToRead = credential.owner.userId ?? null;
      workspaceIds = share
        ? [share.workspaceId]
        : (await listVaultHomesOffMain(dataRoot)).workspaces
            .filter(({ lifecycleState }) => lifecycleState !== 'archived')
            .map(({ workspaceId }) => workspaceId);
    } else {
      workspaceIds = [credential.owner.workspaceId];
    }

    if (userIdToRead) {
      unread.push(...(await readFrom({ ownerScope: 'user', userId: userIdToRead })));
    }

    const unreadWorkspaces = new Map<string, readonly unknown[]>();
    for (const workspaceId of workspaceIds) {
      if (!workspaceId) continue;
      const failures = await readFrom({ ownerScope: 'workspace', workspaceId });
      if (failures.length > 0) unreadWorkspaces.set(workspaceId, failures);
    }
    if (unreadWorkspaces.size > 0) {
      // No Worker holds a credential in a Workspace without an open Sandbox, so nothing is hidden there.
      const open = await listOpenExecutionSandboxesOffMain(dataRoot);
      const working = new Set(
        open.flatMap(({ workspaceId, members }) => [
          workspaceId,
          ...members.map((member) => member.workspaceId),
        ])
      );
      for (const [workspaceId, failures] of unreadWorkspaces) {
        if (share || working.has(workspaceId)) {
          unreadWorkspaceIds.add(workspaceId);
          unread.push(...failures);
        }
      }
    }
  } catch (error) {
    unread.push(error);
  }
  return { grantIds, evidence, unread, unreadWorkspaceIds };
}

type ThreadReadability = 'allow' | 'hidden' | 'error';

/** Checks whether the viewer may see one Thread ID; failures fail closed as hidden and incomplete. */
async function canViewerReadThread(
  dataRoot: string,
  viewer: CredentialHolderViewer | undefined,
  workspaceId: string,
  threadId: string,
  cache: Map<string, ThreadReadability>
): Promise<ThreadReadability> {
  if (!viewer) return 'allow';
  const cacheKey = `${workspaceId}\0${threadId}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const { context, runtimeConfig } = viewer;
  let result: ThreadReadability = 'hidden';
  try {
    if (context.kind === 'public') {
      const sameWorkspaceScope =
        context.scope.kind === 'workspace' && context.scope.workspaceId === workspaceId;
      if (!sameWorkspaceScope) {
        let allowed = false;
        try {
          allowed =
            authorizeWorkspace({ dataRoot }, publicOperationActor(context), workspaceId, {
              policyOperation: 'workspace.read',
              mutating: false,
            }) !== null;
        } catch {
          allowed = false;
        }
        if (!allowed) {
          cache.set(cacheKey, 'hidden');
          return 'hidden';
        }
      }
    }
    const audience = await getThreadAudience(
      workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
      threadId
    );
    if (!audience) {
      result = 'hidden';
    } else {
      result = mayUseThread(
        { dataRoot, runtimeConfig },
        context,
        workspaceId,
        audience,
        'thread.read'
      )
        ? 'allow'
        : 'hidden';
    }
  } catch {
    result = 'error';
  }
  cache.set(cacheKey, result);
  return result;
}

/**
 * Single source of truth for finding which open Workers and Core connection programs hold a
 * credential value versus use it through OpenKit. Shared by `vault.withdrawal-preview`, ordinary
 * withdrawal, and emergency withdrawal.
 */
export async function findCredentialHolders(
  dataRoot: string,
  target: CredentialHolderTarget,
  viewer?: CredentialHolderViewer,
  observeWorkerUse?: (use: VaultUseRecord) => void
): Promise<CredentialHoldersInspection> {
  const isOneUse = 'useId' in target;
  const { grantIds, evidence, unread, unreadWorkspaceIds } = isOneUse
    ? {
        grantIds: new Set<string>(),
        evidence: [] as VaultUseRecord[],
        unread: [] as unknown[],
        unreadWorkspaceIds: new Set<string>(),
      }
    : await readUseOf(dataRoot, target);

  const withValueLaunchIds = new Set<string>(isOneUse ? [target.launchId] : []);
  const mediatedLaunchIds = new Set<string>();
  const withValuePrograms = new Map<string, CredentialHolderProgram>();
  let gatewayExposure = false;
  let shownToPerson = false;
  let missingSession = false;

  for (const item of evidence) {
    if (item.outcome !== 'succeeded') continue;
    if ('grantId' in target) {
      if (item.grantId === null || !grantIds.has(item.grantId)) continue;
    } else if ('referenceId' in target) {
      if (
        item.vaultReferenceId !== target.referenceId &&
        (item.grantId === null || !grantIds.has(item.grantId))
      )
        continue;
    }

    // Core-internal admin or model-provider uses never hand values to Workers or connection programs.
    if (item.resolvingPath === 'admin' || item.resolvingPath === 'provider') {
      continue;
    }
    if (item.resolvingPath === 'person') {
      shownToPerson = true;
      continue;
    }

    // Local launches still identify uncollected files after a proved stop. A copy has no local launch.
    if (item.holderEndProof === 'not-followed') continue;
    if (item.holderKind === 'program') {
      if (!isHolderEndProofKnown(item.holderEndedAt, item.holderEndProof)) {
        const program: CredentialHolderProgram = {
          connectionId: item.connectionId ?? item.target ?? item.useId,
          sessionId: item.holderId ?? null,
        };
        withValuePrograms.set(programKey(program), program);
      }
      continue;
    }

    if (item.holderKind == null) {
      if (item.injectionPath === 'gateway-only' || item.injectionPath === null) {
        gatewayExposure = true;
      }
      if (item.launchId) mediatedLaunchIds.add(item.launchId);
      continue;
    }

    if (item.launchId) {
      withValueLaunchIds.add(item.launchId);
      if (!isHolderEndProofKnown(item.holderEndedAt, item.holderEndProof)) observeWorkerUse?.(item);
    } else if (!isHolderEndProofKnown(item.holderEndedAt, item.holderEndProof)) {
      missingSession = true;
    }
  }

  for (const launchId of withValueLaunchIds) mediatedLaunchIds.delete(launchId);

  let openSandboxes: Awaited<ReturnType<typeof listOpenExecutionSandboxesOffMain>> = [];
  let openSandboxesReadable = true;
  try {
    openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot);
  } catch (error) {
    openSandboxesReadable = false;
    unread.push(error);
  }

  const openSandboxWorkspaceIds = new Set<string>();
  for (const sandbox of openSandboxes) {
    if (sandbox.workspaceId) openSandboxWorkspaceIds.add(sandbox.workspaceId);
    for (const member of sandbox.members) {
      openSandboxWorkspaceIds.add(member.workspaceId);
      // Unknown exposure counts as exposed (A-VLT-13, A-VLT-21): if a Workspace's use records
      // cannot be read, any open Sandbox in that Workspace can hold the credential and must be
      // stopped on emergency revocation.
      if (unreadWorkspaceIds.has(member.workspaceId)) {
        withValueLaunchIds.add(member.launchId);
      }
    }
    if (sandbox.launchId && sandbox.workspaceId && unreadWorkspaceIds.has(sandbox.workspaceId)) {
      withValueLaunchIds.add(sandbox.launchId);
    }
  }
  for (const launchId of withValueLaunchIds) mediatedLaunchIds.delete(launchId);

  const readabilityCache = new Map<string, ThreadReadability>();
  const projectGroup = async (launchIds: ReadonlySet<string>) => {
    const visibleMap = new Map<
      string,
      { readonly turn: CredentialHolderTurn; readonly launchIds: Set<string> }
    >();
    const hiddenMap = new Map<string, Set<string>>();
    let readabilityIncomplete = false;

    const recordHolder = async (
      workspaceId: string,
      threadId: string,
      turnId: string,
      launchId: string
    ) => {
      const turn: CredentialHolderTurn = { threadId, turnId };
      const key = turnKey(turn);
      const existingVisible = visibleMap.get(key);
      if (existingVisible) {
        existingVisible.launchIds.add(launchId);
        return;
      }
      const existingHidden = hiddenMap.get(key);
      if (existingHidden) {
        existingHidden.add(launchId);
        return;
      }
      const access = await canViewerReadThread(
        dataRoot,
        viewer,
        workspaceId,
        threadId,
        readabilityCache
      );
      if (access === 'allow') {
        visibleMap.set(key, { turn, launchIds: new Set([launchId]) });
      } else {
        hiddenMap.set(key, new Set([launchId]));
        if (access === 'error') readabilityIncomplete = true;
      }
    };

    for (const sandbox of openSandboxes) {
      const memberLaunchIds = new Set<string>();
      for (const member of sandbox.members) {
        memberLaunchIds.add(member.launchId);
        if (!launchIds.has(member.launchId)) continue;
        await recordHolder(member.workspaceId, member.threadId, member.turnId, member.launchId);
      }
      if (
        sandbox.launchId &&
        !memberLaunchIds.has(sandbox.launchId) &&
        launchIds.has(sandbox.launchId)
      ) {
        if (sandbox.workspaceId && sandbox.threadId && sandbox.turnId) {
          await recordHolder(
            sandbox.workspaceId,
            sandbox.threadId,
            sandbox.turnId,
            sandbox.launchId
          );
        } else {
          readabilityIncomplete = true;
        }
      }
    }
    return {
      turns: sortTurns([...visibleMap.values()].map((entry) => entry.turn)),
      visibleMap,
      hiddenMap,
      hiddenKeys: new Set(hiddenMap.keys()),
      readabilityIncomplete,
    };
  };

  const [withValueProjection, mediatedProjection] = await Promise.all([
    projectGroup(withValueLaunchIds),
    projectGroup(mediatedLaunchIds),
  ]);

  const openWithValueLaunchIds = new Set<string>();
  for (const sandbox of openSandboxes) {
    for (const launchId of openSandboxLaunchesOf(sandbox)) {
      if (withValueLaunchIds.has(launchId)) openWithValueLaunchIds.add(launchId);
    }
  }

  const baseComplete = unread.length === 0 && !missingSession;
  const sortedPrograms = sortPrograms([...withValuePrograms.values()]);
  return {
    grantIds,
    withValueLaunchIds,
    openWithValueLaunchIds,
    openSandboxesReadable,
    openSandboxWorkspaceIds,
    mediatedLaunchIds,
    withValuePrograms,
    withValue: {
      ...(shownToPerson ? { shownToPerson: true } : {}),
      turns: withValueProjection.turns,
      hiddenCount: withValueProjection.hiddenKeys.size,
      complete: baseComplete && !withValueProjection.readabilityIncomplete,
      ...(sortedPrograms.length > 0 ? { programs: sortedPrograms } : {}),
    },
    mediated: {
      turns: mediatedProjection.turns,
      hiddenCount: mediatedProjection.hiddenKeys.size,
      complete: baseComplete && !mediatedProjection.readabilityIncomplete,
    },
    withValueTurnLaunches: withValueProjection.visibleMap,
    hiddenWithValueLaunches: withValueProjection.hiddenMap,
    hiddenWithValueKeys: withValueProjection.hiddenKeys,
    gatewayExposure,
    missingSession,
    unread,
  };
}

/**
 * Computes `stoppedTurns` and `stillMayHave` from before/after holder inspections and per-launch
 * stop proof outcomes. Only holders whose stop is proved (by `stopOutcomes` or by a complete
 * post-wait inspection) count as stopped; every unproved holder from `before` remains named in
 * `stillMayHave` even when the post-wait reading fails (A-VLT-13).
 */
export function reconcileEmergencyHolders(
  before: CredentialHoldersInspection,
  after: CredentialHoldersInspection,
  stopOutcomes: ReadonlyMap<string, 'proved' | 'unproved'>,
  options: {
    readonly stopUnavailable: boolean;
    readonly stopWishMarkIncomplete: boolean;
    readonly endingDispatchUnproved?: boolean | undefined;
  }
): { readonly stoppedTurns: CredentialHolders; readonly stillMayHave: VaultValueExposure } {
  // Compare against the union of visible and hidden post-wait holders so a change in Thread read
  // rights during the wait never counts an open Turn as stopped or reports it twice.
  const afterAllKeys = new Set<string>([
    ...after.withValue.turns.map(turnKey),
    ...after.withValueTurnLaunches.keys(),
    ...after.hiddenWithValueKeys,
  ]);
  const isProvedStopped = (launchIds: ReadonlySet<string>): boolean => {
    for (const id of launchIds) if (stopOutcomes.get(id) === 'unproved') return false;
    if (after.withValue.complete) return true;
    if (options.stopUnavailable || launchIds.size === 0) return false;
    return [...launchIds].every((id) => stopOutcomes.get(id) === 'proved');
  };

  const stoppedVisible: CredentialHolderTurn[] = [];
  const remainingVisible = new Map<string, CredentialHolderTurn>(
    after.withValue.turns.map((turn) => [turnKey(turn), turn])
  );
  for (const [key, { turn, launchIds }] of before.withValueTurnLaunches) {
    if (afterAllKeys.has(key)) continue;
    if (isProvedStopped(launchIds)) {
      stoppedVisible.push(turn);
    } else if (!remainingVisible.has(key)) {
      remainingVisible.set(key, turn);
    }
  }

  let stoppedHiddenCount = 0;
  const remainingHidden = new Set<string>(after.hiddenWithValueKeys);
  for (const [key, launchIds] of before.hiddenWithValueLaunches) {
    if (afterAllKeys.has(key)) continue;
    if (isProvedStopped(launchIds)) {
      stoppedHiddenCount += 1;
    } else {
      remainingHidden.add(key);
    }
  }

  const stoppedPrograms: CredentialHolderProgram[] = [];
  const remainingPrograms = new Map<string, CredentialHolderProgram>(after.withValuePrograms);
  for (const [key, program] of before.withValuePrograms) {
    if (remainingPrograms.has(key)) continue;
    if (after.withValue.complete && !options.endingDispatchUnproved) {
      stoppedPrograms.push(program);
    } else {
      remainingPrograms.set(key, program);
    }
  }
  const sortedStoppedPrograms = sortPrograms(stoppedPrograms);
  const sortedRemainingPrograms = sortPrograms([...remainingPrograms.values()]);

  const hasUnproved = [...stopOutcomes.values()].some((status) => status === 'unproved');
  const stillMayHaveTurns = sortTurns([...remainingVisible.values()]);
  const stillMayHaveComplete =
    after.withValue.complete &&
    !options.stopUnavailable &&
    !options.stopWishMarkIncomplete &&
    !options.endingDispatchUnproved &&
    (!hasUnproved || stillMayHaveTurns.length > 0 || remainingHidden.size > 0);

  return {
    stoppedTurns: {
      turns: sortTurns(stoppedVisible),
      hiddenCount: stoppedHiddenCount,
      complete:
        before.withValue.complete &&
        after.withValue.complete &&
        !options.stopUnavailable &&
        !options.endingDispatchUnproved,
      ...(sortedStoppedPrograms.length > 0 ? { programs: sortedStoppedPrograms } : {}),
    },
    stillMayHave: {
      ...(before.withValue.shownToPerson || after.withValue.shownToPerson
        ? { shownToPerson: true }
        : {}),
      turns: stillMayHaveTurns,
      hiddenCount: remainingHidden.size,
      complete: stillMayHaveComplete,
      ...(sortedRemainingPrograms.length > 0 ? { programs: sortedRemainingPrograms } : {}),
    },
  };
}

/** Builds the read-only withdrawal preview for a Workspace secret or grant from the shared holder finder. */
export async function buildWithdrawalPreview(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly targetKind: 'secret' | 'grant';
  readonly reference: VaultReferenceRecord;
  readonly grantId: string | null;
  readonly status: WithdrawalPreviewResponse['status'];
  readonly viewer: CredentialHolderViewer;
}): Promise<WithdrawalPreviewResponse> {
  const { dataRoot, workspaceId, targetKind, reference, grantId, status, viewer } = input;
  const target: CredentialHolderTarget =
    targetKind === 'grant'
      ? { grantId: grantId!, workspaceId }
      : { referenceId: reference.referenceId, owner: { ownerScope: 'workspace', workspaceId } };

  const inspected = await findCredentialHolders(dataRoot, target, viewer);

  const affectedBindings: WithdrawalAffectedBinding[] = [];
  const seenBindingKeys = new Set<string>();
  let bindingsComplete = true;

  const snapshot = viewer.runtimeConfig?.current();
  const loadedWorkspace = snapshot ? projectedWorkspaceSettings(snapshot, workspaceId) : null;
  if (loadedWorkspace) {
    const manifestNameById = new Map(
      snapshot!.agentManifests.map((manifest) => [manifest.id, manifest.displayName])
    );
    for (const agent of loadedWorkspace.config.workspace.agents) {
      const usesGrant = agent.credentialBindings?.some((binding) =>
        inspected.grantIds.has(binding.vaultGrantId)
      );
      if (!usesGrant) continue;
      const key = `agent:${agent.agentId}`;
      if (seenBindingKeys.has(key)) continue;
      seenBindingKeys.add(key);
      affectedBindings.push({
        kind: 'agent',
        id: agent.agentId,
        name: manifestNameById.get(agent.agentId) ?? agent.agentId,
      });
    }
  }

  if (inspected.grantIds.size > 0) {
    try {
      const catalog = await readToolServersOffMain(dataRoot, workspaceId, CORE_CALLER);
      for (const server of catalog.servers) {
        if (!server.enabled) continue;
        const usesGrant = server.credentialBindings.some((binding) =>
          inspected.grantIds.has(binding.vaultGrantId)
        );
        if (!usesGrant) continue;
        const key = `mcp-server:${server.id}`;
        if (seenBindingKeys.has(key)) continue;
        seenBindingKeys.add(key);
        affectedBindings.push({
          kind: 'mcp-server',
          id: server.id,
          name: server.id,
        });
      }
    } catch {
      bindingsComplete = false;
    }
  }

  affectedBindings.sort(
    (left, right) => compareCodeUnits(left.kind, right.kind) || compareCodeUnits(left.id, right.id)
  );

  let hasUncollectedOrActiveValueHolders =
    inspected.withValue.turns.length > 0 ||
    inspected.withValue.hiddenCount > 0 ||
    !inspected.withValue.complete;
  let uncollectedReadComplete = true;

  if (!hasUncollectedOrActiveValueHolders && inspected.withValueLaunchIds.size > 0) {
    try {
      const wsTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
      const uncollected = (await getCoreStorageClient(dataRoot).read(
        wsTarget,
        filesSyncStorageOperations.ops.captureRead,
        {
          workspaceId,
          caller: CORE_CALLER,
          query: { kind: 'uncollected-launches' },
        }
      )) as { readonly launchIds: readonly string[] };
      hasUncollectedOrActiveValueHolders = uncollected.launchIds.some((launchId) =>
        inspected.withValueLaunchIds.has(launchId)
      );
    } catch {
      hasUncollectedOrActiveValueHolders = true;
      uncollectedReadComplete = false;
    }
  }

  return {
    workspaceId,
    targetKind,
    referenceId: reference.referenceId,
    grantId,
    secretKind: reference.secretKind,
    status,
    workersWithValue: {
      ...inspected.withValue,
      complete: inspected.withValue.complete && uncollectedReadComplete,
    },
    workersUsingThroughOpenKit: {
      ...inspected.mediated,
      complete: inspected.mediated.complete && bindingsComplete,
    },
    affectedAgentsAndTools: affectedBindings,
    filesImpact: {
      scope: targetKind,
      closureDuration: targetKind === 'secret' ? 'permanent' : 'until-new-grant',
      hasUncollectedOrActiveValueHolders,
      summary: targetKind === 'secret' ? SECRET_FILES_IMPACT_SUMMARY : GRANT_FILES_IMPACT_SUMMARY,
    },
    providerRevocationUrl: providerRevocationUrlForSecretKind(reference.secretKind),
  };
}

/**
 * Inspects current Vault credential holders and produces the redacted release input for M4/M5
 * placement, fencing and cleanup decisions. Unproved or unreadable stores stay `complete: false`.
 */
export async function inspectVaultHolderReleaseInput(
  dataRoot: string,
  target: CredentialHolderTarget,
  viewer?: CredentialHolderViewer
): Promise<VaultHolderReleaseInput> {
  const inspection = await findCredentialHolders(dataRoot, target, viewer);
  return {
    withValueLaunchIds: [...inspection.withValueLaunchIds].sort(),
    openWithValueLaunchIds: [...inspection.openWithValueLaunchIds].sort(),
    openSandboxesReadable: inspection.openSandboxesReadable,
    openSandboxWorkspaceIds: [...inspection.openSandboxWorkspaceIds].sort(),
    mediatedLaunchIds: [...inspection.mediatedLaunchIds].sort(),
    programHolderCount: inspection.withValuePrograms.size,
    gatewayExposure: inspection.gatewayExposure,
    complete: inspection.unread.length === 0 && inspection.openSandboxesReadable,
  };
}
