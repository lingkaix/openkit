import type { NanoHostHarnessContinuityInspection } from './nanohost-harness.js';
import { notifySchedulerCapacityRelease } from './scheduler-capacity-wake.js';
import type { WorkerGovernanceBackendSessionIdentity } from './worker-governance-backend.js';

export type TerminalMemberCloseReleaseState = { close: boolean; scopes: boolean };

export type TerminalMemberCloseSharedSandboxCache = {
  readonly sandboxBindingRef: string;
  readonly runtimeTargetId: string;
  readonly sandboxRuntimeId: string;
  readonly originPhysicalEpoch: string;
  readonly sandboxCompatibilityKey: string;
};

/** Joins terminal close and Core scope release before waking scheduler capacity. */
export function markTerminalMemberCloseRelease(input: {
  readonly terminalMemberCloseReleases: Map<string, TerminalMemberCloseReleaseState>;
  readonly dataRoot: string;
  readonly attemptId: string;
  readonly part: 'close' | 'scopes';
}): void {
  const { terminalMemberCloseReleases, dataRoot, attemptId, part } = input;
  const state = terminalMemberCloseReleases.get(attemptId) ?? {
    close: false,
    scopes: false,
  };
  state[part] = true;
  if (!state.close || !state.scopes) {
    terminalMemberCloseReleases.set(attemptId, state);
    return;
  }
  terminalMemberCloseReleases.delete(attemptId);
  notifySchedulerCapacityRelease(dataRoot);
}

/** Binds the optional backend hook without adding a multi-module bridge unit. */
export function attachReleaseTerminalMemberCloseCapacity(
  backend: { releaseTerminalMemberCloseCapacity?: (attemptId: string) => void },
  ctx: {
    readonly terminalMemberCloseReleases: Map<string, TerminalMemberCloseReleaseState>;
    readonly dataRoot: string;
  }
): void {
  backend.releaseTerminalMemberCloseCapacity = (attemptId) =>
    markTerminalMemberCloseRelease({ ...ctx, attemptId, part: 'scopes' });
}

/** Closes the exact terminal Harness participant and joins durable capacity bookkeeping. */
export async function closeTerminalHarnessMember<
  Census extends {
    readonly rows: readonly {
      readonly launchId: string | null;
      readonly participantState: string;
      readonly currentTurnId: string | null;
      readonly cleanupState: string;
      readonly activeTurnCount: number;
      readonly operationState: string;
      readonly harnessInstanceId: string | null;
      readonly harnessBindingRef: string | null;
      readonly harnessCompatibilityKey: string | null;
      readonly harnessHandleId: string | null;
      readonly nativeHandleDigest: string | null;
    }[];
    readonly sandbox: {
      readonly sandboxRuntimeId: string;
      readonly sandboxBindingRef: string;
      readonly physicalEpoch: string;
      readonly runtimeTargetId: string;
      readonly lifecycleState: string;
      readonly healthState: string;
      readonly drainState: string;
      readonly cleanupState: string;
    };
    readonly target?: {
      readonly ready?: boolean;
      readonly predecessorFenced?: boolean;
      readonly deploymentId: string;
      readonly physicalEpoch: string | null;
    } | null;
  },
>(input: {
  readonly attemptId: string;
  readonly identity: WorkerGovernanceBackendSessionIdentity;
  readonly runtimeTargetId: string;
  readonly assertNanoHostOwner: () => void;
  readonly findDurableSandboxBinding: (
    identity: WorkerGovernanceBackendSessionIdentity
  ) => Promise<{
    readonly sandboxBindingRef: string;
    readonly sandboxRuntimeId: string;
    readonly originPhysicalEpoch: string;
  } | null>;
  readonly readPrebindCensus: (sandboxBindingRef: string) => Promise<Census | null>;
  readonly terminalMemberCloseReleases: Map<string, TerminalMemberCloseReleaseState>;
  readonly closeDurableHarnessHandle: (
    inspection: NanoHostHarnessContinuityInspection,
    memberClose: {
      readonly kind: 'closeout';
      readonly attemptId: string;
      readonly queued: () => void;
    }
  ) => Promise<void>;
}): Promise<void> {
  const {
    attemptId,
    identity,
    runtimeTargetId,
    assertNanoHostOwner,
    findDurableSandboxBinding,
    readPrebindCensus,
    terminalMemberCloseReleases,
    closeDurableHarnessHandle,
  } = input;
  assertNanoHostOwner();
  const durableSandbox = await findDurableSandboxBinding(identity);
  if (!durableSandbox)
    throw new Error('NanoHost terminal member close lost its exact physical Sandbox.');
  const census = await readPrebindCensus(durableSandbox.sandboxBindingRef);
  const row = census?.rows.find((candidate) => candidate.launchId === identity.launchId);
  if (
    !census ||
    census.rows.length !== 1 ||
    !row ||
    census.sandbox.sandboxRuntimeId !== durableSandbox.sandboxRuntimeId ||
    census.sandbox.sandboxBindingRef !== durableSandbox.sandboxBindingRef ||
    census.sandbox.physicalEpoch !== durableSandbox.originPhysicalEpoch ||
    census.sandbox.runtimeTargetId !== runtimeTargetId ||
    census.sandbox.lifecycleState !== 'open' ||
    census.sandbox.healthState !== 'ready' ||
    census.sandbox.drainState !== 'accepting' ||
    census.sandbox.cleanupState !== 'clean' ||
    census.target?.ready !== true ||
    census.target.predecessorFenced !== true ||
    census.target.deploymentId !== identity.deploymentId ||
    census.target.physicalEpoch !== census.sandbox.physicalEpoch ||
    row.participantState !== 'closing' ||
    row.currentTurnId !== null ||
    row.cleanupState !== 'clean' ||
    row.activeTurnCount !== 0 ||
    !['idle', 'settled'].includes(row.operationState) ||
    !row.harnessInstanceId ||
    !row.harnessBindingRef ||
    !row.harnessCompatibilityKey ||
    !row.harnessHandleId ||
    !row.nativeHandleDigest
  )
    throw new Error('NanoHost terminal member close does not match the exact closing participant.');
  const inspection: NanoHostHarnessContinuityInspection = {
    launchId: identity.launchId,
    harnessHandleId: row.harnessHandleId,
    harnessBindingRef: row.harnessBindingRef,
    harnessCompatibilityKey: row.harnessCompatibilityKey,
    harnessInstanceId: row.harnessInstanceId,
    nativeHandleDigest: row.nativeHandleDigest,
    reusable: false,
  };
  const queued = Promise.withResolvers<void>();
  if (!terminalMemberCloseReleases.has(attemptId))
    terminalMemberCloseReleases.set(attemptId, { close: false, scopes: false });
  const settlement = closeDurableHarnessHandle(inspection, {
    kind: 'closeout',
    attemptId,
    queued: () => queued.resolve(),
  });
  void settlement.catch((error: unknown) => {
    queued.reject(
      error instanceof Error
        ? error
        : new Error('NanoHost terminal member close could not be queued.')
    );
  });
  await queued.promise;
}

/** Proves a compatible resident Sandbox is empty and eligible for closeout reuse. */
export async function inspectEmptyResidentSandbox<
  Census extends {
    readonly target: { readonly physicalEpoch: string };
    readonly sandboxes: readonly {
      readonly sandboxBindingRef: string;
      readonly sandboxRuntimeId: string;
      readonly originPhysicalEpoch: string;
      readonly sandboxCompatibilityKey: string;
      readonly lifecycleState: string;
      readonly healthState: string;
      readonly drainState: string;
      readonly cleanupState: string;
      readonly launchIds: readonly unknown[];
      readonly activeBindings: readonly unknown[];
      readonly bindings: readonly unknown[];
      readonly domainAttempts: readonly unknown[];
      readonly openAttempt: unknown;
      readonly conflictingLaunch: unknown;
      readonly retainedHandles: readonly string[];
      readonly harnesses: readonly {
        readonly harnessCompatibilityKey: string;
        readonly lifecycleState: string;
        readonly drainState: string;
        readonly closeCleanupRequired: boolean;
        readonly activeTurnCount: number;
        readonly openSessionCount: number;
        readonly operationState: string;
        readonly harnessInstanceId: string;
      }[];
    }[];
  },
>(input: {
  readonly sandboxCompatibilityKey: string;
  readonly harnessCompatibilityKey: string;
  readonly snapshotId: string;
  readonly scope: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
  };
  readonly runtimeTargetId: string;
  readonly readLocalSandbox: (
    compatibilityKey: string
  ) => TerminalMemberCloseSharedSandboxCache | undefined;
  readonly listSessionsOnTarget: (runtimeTargetId: string) => readonly {
    readonly attemptId: string;
    readonly sandboxBindingRef: string;
  }[];
  readonly readCapacityCensus: (request: {
    readonly scope: {
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string;
    };
    readonly snapshotId: string;
    readonly runtimeTargetId: string;
    readonly sessionsOnTarget: readonly {
      readonly attemptId: string;
      readonly sandboxBindingRef: string;
    }[];
  }) => Promise<Census | null>;
}): Promise<{ readonly sandboxBindingRef: string } | null> {
  const {
    sandboxCompatibilityKey: desiredKey,
    harnessCompatibilityKey,
    snapshotId,
    scope,
    runtimeTargetId,
    readLocalSandbox,
    listSessionsOnTarget,
    readCapacityCensus,
  } = input;
  const local = readLocalSandbox(desiredKey);
  if (!local) return null;
  const { workspaceId, threadId, turnId } = scope;
  const census = await readCapacityCensus({
    scope: { workspaceId, threadId, turnId },
    snapshotId,
    runtimeTargetId,
    sessionsOnTarget: listSessionsOnTarget(runtimeTargetId),
  });
  const sandbox = census?.sandboxes.find(
    (candidate) => candidate.sandboxBindingRef === local.sandboxBindingRef
  );
  if (!census || !sandbox) return null;
  if (
    local.runtimeTargetId !== runtimeTargetId ||
    local.sandboxRuntimeId !== sandbox.sandboxRuntimeId ||
    local.originPhysicalEpoch !== sandbox.originPhysicalEpoch ||
    local.sandboxCompatibilityKey !== sandbox.sandboxCompatibilityKey
  )
    throw new Error('NanoHost cached Sandbox contradicts its admitted resident row.');
  const harness = sandbox.harnesses.find(
    (candidate) => candidate.harnessCompatibilityKey === harnessCompatibilityKey
  );
  if (
    sandbox.sandboxCompatibilityKey !== desiredKey ||
    sandbox.originPhysicalEpoch !== census.target.physicalEpoch ||
    sandbox.lifecycleState !== 'open' ||
    sandbox.healthState !== 'ready' ||
    sandbox.drainState !== 'accepting' ||
    sandbox.cleanupState !== 'clean' ||
    sandbox.launchIds.length !== 0 ||
    sandbox.activeBindings.length !== 0 ||
    sandbox.bindings.length !== 0 ||
    sandbox.domainAttempts.length !== 0 ||
    sandbox.openAttempt ||
    sandbox.conflictingLaunch ||
    !harness ||
    harness.lifecycleState !== 'open' ||
    harness.drainState !== 'accepting' ||
    harness.closeCleanupRequired ||
    harness.activeTurnCount !== 0 ||
    harness.openSessionCount !== 0 ||
    !['idle', 'settled'].includes(harness.operationState) ||
    sandbox.retainedHandles.includes(harness.harnessInstanceId)
  )
    return null;
  return { sandboxBindingRef: local.sandboxBindingRef };
}
