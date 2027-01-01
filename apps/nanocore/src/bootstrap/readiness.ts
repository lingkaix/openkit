import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { BootReadinessSnapshot } from '@openkit/app-api-schemas';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { BootConfigError } from '../config/mode.js';
import { isSqliteLockError, OperationError } from '../operation-error-core.js';
import type { WaitingResults } from '../runtime/turn-execution.js';
import {
  ControlStoreNoSpaceError,
  isControlStoreUnavailableError,
} from '../storage/control-store-errors.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';

/** Closed safe storage refusal category exposed to authorized readiness/routes without raw errors. */
export type ScopeFailureCategory =
  | 'missing'
  | 'corrupt'
  | 'unsupported'
  | 'unreadable'
  | 'full'
  | 'migration-failed'
  | 'unavailable';

/** Closed checks that represent a true quarantined scope for retirement and cleanup views. */
export type ScopeQuarantineCheck = 'layout' | 'database' | 'records' | 'recovery';

/** Closed safe explanation kind for a held scope whose files stay preserved. */
export type ScopeFailureDetail = 'unpublished-candidate-kept';

/** A refused authority or unavailable projection; never persisted or used as replacement truth. */
export interface ScopeAdmissionFailure {
  readonly scope: 'workspace' | 'user' | 'extension' | 'service';
  readonly id: string;
  readonly check: 'layout' | 'database' | 'records' | 'recovery' | 'index' | 'retired';
  /** Closed safe refusal category for A-STO-25 route and readiness distinction. */
  readonly reasonCategory?: ScopeFailureCategory;
  /** Closed safe human-readable explanation selector without paths or file content. */
  readonly detail?: ScopeFailureDetail;
  /** First unsupported canonical feature identifier; excludes arbitrary record or parser content. */
  readonly requiredFeature?: string;
  /** Boot Workspace walk that observed the failure; absent for ordinary scope admission. */
  readonly stage?: BootWorkspaceWalkStage;
  /** Underlying storage or integrity cause preserved for diagnostics without exposing secrets. */
  readonly cause?: unknown;
}

/** Boot steps that walk Workspaces and attribute a local failure to its Workspace. */
export type BootWorkspaceWalkStage = 'assistant-turn-recovery' | 'worker-turn-recovery';

const SCOPE_CATEGORY_DISPOSITION: Record<ScopeFailureCategory, 'unavailable' | 'quarantined'> = {
  missing: 'quarantined',
  corrupt: 'quarantined',
  unsupported: 'quarantined',
  unreadable: 'quarantined',
  full: 'quarantined',
  'migration-failed': 'quarantined',
  unavailable: 'unavailable',
};

/** Derives the closed ScopeFailureCategory from a typed storage or boot cause without loading a native SQLite driver. */
export function deriveScopeFailureCategory(cause: unknown): ScopeFailureCategory | undefined {
  if (isControlStoreUnavailableError(cause) || isSqliteLockError(cause)) return 'unavailable';
  if (cause instanceof ControlStoreNoSpaceError) return 'full';
  if (cause instanceof BootConfigError) {
    if (
      cause.code === 'policy_upgrade_required' ||
      cause.code.startsWith('migration_unsupported_')
    ) {
      return 'unsupported';
    }
    if (cause.code === 'policy_head_missing') return 'corrupt';
    return 'migration-failed';
  }
  if (cause instanceof ControlStoreWorkerError && cause.commit === 'not-committed') {
    const stage = cause.diagnostic?.stage;
    if (
      cause.code === 'integrity' &&
      (stage === undefined || stage === 'open' || stage === 'execute')
    ) {
      return 'corrupt';
    }
    if (stage !== undefined && stage !== 'open') return undefined;
    switch (cause.code) {
      case 'not-open':
        return 'corrupt';
      case 'owner-missing':
        return 'missing';
      case 'owner-unsupported':
      case 'migration_unsupported_core':
      case 'migration_unsupported_user':
      case 'migration_unsupported_workspace':
      case 'migration_unsupported_app':
        return 'unsupported';
      case 'migration_missing':
      case 'migration_failed':
        return 'migration-failed';
      case 'no-space':
        return 'full';
      default:
        return undefined;
    }
  }
  if (cause instanceof OperationError) {
    if (cause.storageCheck === 'workspace-identity-read') return 'corrupt';
    return cause.cause !== undefined ? deriveScopeFailureCategory(cause.cause) : undefined;
  }
  return undefined;
}

/** Classifies an unrecorded failure observed during session start without mutating the registry. */
export function classifyUnrecordedScopeFailure(
  cause: unknown
): 'damage' | 'unavailable' | 'unknown' {
  const category = deriveScopeFailureCategory(cause);
  if (category === undefined) return 'unknown';
  return SCOPE_CATEGORY_DISPOSITION[category] === 'unavailable' ? 'unavailable' : 'damage';
}

/** Turns a recorded hold into its public refusal answer through an exhaustive category map. */
export function scopeFailureError(failure: ScopeAdmissionFailure): OperationError {
  const disposition =
    failure.reasonCategory !== undefined
      ? SCOPE_CATEGORY_DISPOSITION[failure.reasonCategory]
      : 'quarantined';
  const options = failure.cause !== undefined ? { cause: failure.cause } : undefined;
  if (disposition === 'unavailable') {
    return new OperationError(
      'operation_storage_unavailable',
      'Storage is busy. Inspect the original request outcome before retrying.',
      503,
      options
    );
  }
  if (failure.detail === 'unpublished-candidate-kept') {
    const message =
      failure.reasonCategory === 'unsupported'
        ? 'This Workspace could not be checked because it uses a newer storage format, and its files are kept. Ask an administrator to check storage readiness; your other Workspaces remain available.'
        : 'This Workspace could not be checked and its files are kept. Ask an administrator to check storage readiness; your other Workspaces remain available.';
    return new OperationError('recovery_required', message, 409, options);
  }
  return new OperationError(
    'recovery_required',
    `storage: ${failure.scope} ${failure.id} quarantined; check=${failure.check}; stage=scope-admission.`,
    409,
    options
  );
}

/** Returns the failed check only for a real quarantine, never for unavailable, index, or retired. */
export function scopeQuarantineCheck(
  failure: ScopeAdmissionFailure | undefined
): ScopeQuarantineCheck | null {
  if (!failure) return null;
  if (
    failure.reasonCategory !== undefined &&
    SCOPE_CATEGORY_DISPOSITION[failure.reasonCategory] === 'unavailable'
  ) {
    return null;
  }
  switch (failure.check) {
    case 'layout':
    case 'database':
    case 'records':
    case 'recovery':
      return failure.check;
    case 'index':
    case 'retired':
      return null;
  }
}

// Boot and ordinary callers share refusal until restart or exact-target recovery revalidates authority.
const scopeFailures = new Map<string, Map<string, ScopeAdmissionFailure>>();

/** Records the first failed check; trusted durable retirement supersedes that diagnostic without changing bytes. */
export function refuseScope(dataRoot: string, failure: ScopeAdmissionFailure): void {
  const root = resolve(dataRoot);
  let failures = scopeFailures.get(root);
  if (!failures) {
    failures = new Map();
    scopeFailures.set(root, failures);
  }
  const key = `${failure.scope}:${failure.id}:${failure.check === 'index' ? 'index' : 'authority'}`;
  if (failure.check === 'retired' || !failures.has(key)) {
    let reasonCategory = failure.reasonCategory;
    if (failure.check !== 'index' && failure.check !== 'retired') {
      // Storage that was busy, or that gave no certain result, says nothing about the data. No
      // category of the failed step turns that into damage.
      const derived = deriveScopeFailureCategory(failure.cause);
      reasonCategory = derived === 'unavailable' ? derived : (reasonCategory ?? derived);
    }
    failures.set(key, reasonCategory === undefined ? failure : { ...failure, reasonCategory });
  }
}

/** Runs one named-scope boot step: skips an already-held scope, rethrows shutdown, and logs, records, and reports held on failure. */
export async function runScopedBootStep(
  input: {
    readonly dataRoot: string;
    readonly scope: ScopeAdmissionFailure['scope'];
    readonly id: string;
    readonly check: Exclude<ScopeAdmissionFailure['check'], 'index' | 'retired'>;
    readonly stage?: BootWorkspaceWalkStage | undefined;
    readonly logEvent: string;
    readonly logContext?: Record<string, string | number | boolean | null> | undefined;
    readonly shutdown?: AbortSignal | undefined;
  },
  step: () => Promise<void> | void
): Promise<'completed' | 'held'> {
  input.shutdown?.throwIfAborted();
  if (!isScopeAdmitted(input.dataRoot, input.scope, input.id)) {
    return 'held';
  }
  try {
    await step();
    return isScopeAdmitted(input.dataRoot, input.scope, input.id) ? 'completed' : 'held';
  } catch (cause) {
    input.shutdown?.throwIfAborted();
    logRedactedErrorCause(
      input.logEvent,
      cause,
      input.logContext ?? { scope: input.scope, id: input.id }
    );
    refuseScope(input.dataRoot, {
      scope: input.scope,
      id: input.id,
      check: input.check,
      ...(input.stage !== undefined ? { stage: input.stage } : {}),
      cause,
    });
    return 'held';
  }
}

/** Returns bounded, owner-authored diagnoses for the existing authorized readiness projection. */
export function scopeAdmissionFailures(dataRoot: string): readonly ScopeAdmissionFailure[] {
  return [...(scopeFailures.get(resolve(dataRoot))?.values() ?? [])];
}

/** Returns the current authority refusal for one scope by its exact key, ignoring index diagnostics. */
export function scopeAuthorityFailure(
  dataRoot: string,
  scope: ScopeAdmissionFailure['scope'],
  id: string
): ScopeAdmissionFailure | undefined {
  return scopeFailures.get(resolve(dataRoot))?.get(`${scope}:${id}:authority`);
}

/**
 * Removes only the exact recovery diagnosis after its owner validates the target.
 * The caller proves its current native freeze first; this leaf module never loads the native client.
 */
export function settleWorkspaceRecoveryScope(input: {
  readonly dataRoot: string;
  readonly failure: ScopeAdmissionFailure;
}): void {
  const { failure } = input;
  const failures = scopeFailures.get(resolve(input.dataRoot));
  const key = `workspace:${failure.id}:authority`;
  // A Boot walk hold survives lifecycle settlement; only that walk's revalidation on restart clears it.
  if (
    failure.scope !== 'workspace' ||
    failure.check !== 'recovery' ||
    failure.stage !== undefined ||
    failures?.get(key) !== failure
  )
    throw new OperationError('recovery_required', 'Workspace recovery is not current.', 409);
  failures.delete(key);
}

/**
 * Clears a boot-time database refusal after a committed restore (W1) replaced that damaged
 * generation with a verified successor. Never clears retirement, recovery, layout, or boot-walk holds.
 */
export function settleReplacedWorkspaceDatabaseScope(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
}): void {
  const failures = scopeFailures.get(resolve(input.dataRoot));
  const key = `workspace:${input.workspaceId}:authority`;
  const current = failures?.get(key);
  if (
    current &&
    current.scope === 'workspace' &&
    current.check === 'database' &&
    current.stage === undefined
  ) {
    failures?.delete(key);
  }
}

/** Tests admission without opening or reconstructing a refused scope. */
export function isScopeAdmitted(
  dataRoot: string,
  scope: ScopeAdmissionFailure['scope'],
  id: string,
  captured?: readonly ScopeAdmissionFailure[]
): boolean {
  if (captured)
    return !captured.some(
      (failure) => failure.scope === scope && failure.id === id && failure.check !== 'index'
    );
  return !scopeFailures.get(resolve(dataRoot))?.has(`${scope}:${id}:authority`);
}

/** Refuses dependent operations while leaving other scopes and server authority available. */
export function assertScopeAdmitted(
  dataRoot: string,
  scope: ScopeAdmissionFailure['scope'],
  id: string,
  captured?: readonly ScopeAdmissionFailure[]
): void {
  if (!isScopeAdmitted(dataRoot, scope, id, captured)) {
    const failure = captured
      ? captured.find(
          (failure) => failure.scope === scope && failure.id === id && failure.check !== 'index'
        )!
      : scopeFailures.get(resolve(dataRoot))!.get(`${scope}:${id}:authority`)!;
    throw scopeFailureError(failure);
  }
}

/** Adds scope-local degradation without making a healthy sibling globally unready. */
export function withScopeAdmissionReadiness(
  snapshot: BootReadinessSnapshot,
  dataRoot: string
): BootReadinessSnapshot {
  const failures = scopeAdmissionFailures(dataRoot).filter(
    (failure) =>
      scopeFailures.get(resolve(dataRoot))?.get(`${failure.scope}:${failure.id}:authority`)
        ?.check !== 'retired'
  );
  if (failures.length === 0) return snapshot;
  const subsystems = { ...snapshot.subsystems };
  for (const name of ['storage', 'knowledgeIndex'] as const) {
    const reasons = failures
      .filter((failure) =>
        name === 'knowledgeIndex' ? failure.check === 'index' : failure.check !== 'index'
      )
      .map((failure) => {
        const base = `storage: ${failure.scope} ${failure.id}; check=${failure.check}; stage=${failure.stage ?? 'scope-admission'}.${failure.reasonCategory ? ` reason=${failure.reasonCategory}.` : ''}${failure.requiredFeature ? ` requiredFeature=${failure.requiredFeature}.` : ''}`;
        const explanation =
          failure.detail === 'unpublished-candidate-kept'
            ? failure.reasonCategory === 'unsupported'
              ? ' A Workspace that was being created could not be checked because it uses a newer storage format; its files are kept.'
              : failure.reasonCategory === 'unavailable'
                ? ' A Workspace that was being created could not be checked because storage was busy or gave no certain result; its files are kept. Start Core again.'
                : ' A Workspace that was being created could not be checked because its files could not be read; its files are kept. Make the files readable, then start Core again.'
            : '';
        return {
          code:
            failure.check === 'index'
              ? 'storage.index-unavailable'
              : failure.reasonCategory !== undefined &&
                  SCOPE_CATEGORY_DISPOSITION[failure.reasonCategory] === 'unavailable'
                ? 'storage.scope-unavailable'
                : 'storage.scope-quarantined',
          message: `${base}${explanation}`,
          blocks: [`${failure.scope}:${failure.id}${failure.check === 'index' ? ':index' : ''}`],
        };
      });
    if (reasons.length > 0)
      subsystems[name] = {
        state: subsystems[name].state === 'failed' ? 'failed' : 'degraded',
        reasons: [...subsystems[name].reasons, ...reasons],
      };
  }
  return {
    ...snapshot,
    overall: snapshot.overall === 'failed' ? 'failed' : 'degraded',
    subsystems,
  };
}

const NANOHOST_LISTENER_CERTIFICATE_WARNING_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** Projects the public leaf expiry through the existing readiness reason shape. */
function withNanoHostListenerCertificateReadiness(
  snapshot: BootReadinessSnapshot,
  notAfter: string | null | undefined,
  now: () => number
): BootReadinessSnapshot {
  if (!notAfter) return snapshot;
  const expiry = Date.parse(notAfter);
  const condition =
    !Number.isFinite(expiry) || expiry <= now()
      ? 'expired'
      : expiry - now() <= NANOHOST_LISTENER_CERTIFICATE_WARNING_WINDOW_MS
        ? 'warning'
        : 'valid';
  const message =
    condition === 'expired'
      ? `The active NanoHost listener peer leaf certificate expired at ${notAfter}; renew it and reload the configuration.`
      : condition === 'warning'
        ? `The active NanoHost listener peer leaf certificate notAfter is ${notAfter}; renew it and reload the configuration before expiry.`
        : `The active NanoHost listener peer leaf certificate notAfter is ${notAfter}.`;
  const config = snapshot.subsystems.config;
  const updated = computeBootReadinessSnapshot({
    bootId: snapshot.bootId,
    ...(snapshot.overall === 'failed' ? { criticalFailure: true } : {}),
    subsystems: {
      ...snapshot.subsystems,
      config: {
        state:
          condition === 'expired' && config.state !== 'failed'
            ? ('degraded' as const)
            : config.state,
        reasons: [
          ...config.reasons,
          {
            code: `config.nanohost_listener_certificate_${condition}`,
            message,
            blocks: condition === 'expired' ? ['nanohost.transport.admission'] : [],
          },
        ],
      },
    },
  });
  return {
    ...updated,
    acceptingProductWork: snapshot.acceptingProductWork && updated.acceptingProductWork,
  };
}

type BootSubsystemName = keyof BootReadinessSnapshot['subsystems'];

const BOOT_SUBSYSTEMS: BootSubsystemName[] = [
  'config',
  'storage',
  'policy',
  'vault',
  'scheduler',
  'llmGateway',
  'knowledgeIndex',
];

function subsystemBlocksProductWorkOnFailure(
  subsystem: BootReadinessSnapshot['subsystems'][BootSubsystemName]
): boolean {
  return (
    subsystem.state === 'failed' &&
    subsystem.reasons.some((reason) => reason.blocks.includes('product_work'))
  );
}

/** Input for computing a boot readiness snapshot. */
export interface BootReadinessInput {
  /** Stable boot id for this process run. */
  bootId: string;
  /** Subsystem states to override from the default ready baseline. */
  subsystems?: Partial<BootReadinessSnapshot['subsystems']>;
  /**
   * Whether a critical boot phase failed. Carries actual phase criticality into readiness so
   * critical failures close product admission even if a phase reason omitted `product_work`.
   */
  criticalFailure?: boolean;
}

/**
 * Creates a stable boot id for one NanoCore process run.
 *
 * @returns Boot id.
 */
export function createBootId(): string {
  return `boot_${randomUUID()}`;
}

/**
 * Computes a boot readiness projection from subsystem states.
 *
 * @param input Boot id and subsystem states.
 * @returns App API boot readiness read model.
 */
export function computeBootReadinessSnapshot(input: BootReadinessInput): BootReadinessSnapshot {
  const subsystems = Object.fromEntries(
    BOOT_SUBSYSTEMS.map((name) => [name, input.subsystems?.[name] ?? readySubsystem()])
  ) as BootReadinessSnapshot['subsystems'];
  const hasCriticalFailure =
    input.criticalFailure === true ||
    BOOT_SUBSYSTEMS.some((name) => subsystemBlocksProductWorkOnFailure(subsystems[name]));
  const hasNonReadySubsystem = BOOT_SUBSYSTEMS.some((name) => subsystems[name].state !== 'ready');

  return {
    bootId: input.bootId,
    acceptingProductWork: !hasCriticalFailure,
    overall: hasCriticalFailure ? 'failed' : hasNonReadySubsystem ? 'degraded' : 'ready',
    subsystems,
  };
}

/** The storage does not work as it should while it refuses the result of a Turn that is over. */
function withWaitingResults(
  storage: BootReadinessSnapshot['subsystems']['storage'],
  { waiting, refusedIn }: WaitingResults
): BootReadinessSnapshot['subsystems']['storage'] {
  if (waiting === 0 && refusedIn.length === 0) return storage;
  return {
    state: storage.state === 'failed' ? 'failed' : 'degraded',
    reasons: [
      ...storage.reasons,
      ...(waiting > 0
        ? [
            {
              code: 'storage.turn_results_waiting',
              message: `The storage does not take the result of ${waiting} finished Turn(s) now. OpenKit tries again until it does. Check the free space and the write access of the data directory.`,
              blocks: ['turn.result'],
            },
          ]
        : []),
      ...(refusedIn.length > 0
        ? [
            {
              code: 'storage.turn_results_refused',
              message: `The storage refuses the result of finished Turns, because the database file of Workspace ${refusedIn.join(', ')} is gone or is not the file that OpenKit opened. Only this process still has the result. Put the original file back before OpenKit stops.`,
              blocks: ['turn.result'],
            },
          ]
        : []),
    ],
  };
}

/**
 * Derives readiness from current subsystem facts without probing or retaining another health state.
 *
 * @param input Boot outcomes and current Vault, Gateway supply and scoped index facts.
 * @returns Current diagnosis preserving critical failures and shutdown admission closure.
 */
export function computeCurrentReadiness(input: {
  readonly snapshot: BootReadinessSnapshot;
  readonly vaultHealth: 'available' | 'locked' | 'unavailable';
  readonly llmGatewayAvailable: boolean;
  /** Optional safe explanation when Gateway supply is unavailable (e.g. empty shipped tier). */
  readonly llmGatewayUnavailableMessage?: string | undefined;
  /** The Turns that are over while the storage does not take their result. */
  readonly waitingTurnResults?: WaitingResults | undefined;
  readonly dataRoot: string;
  /** Active peer leaf expiry for the secure dedicated NanoHost listener, or null when plaintext/absent. */
  readonly nanoHostListenerCertificateNotAfter?: string | null;
  /** Current clock for the temporal certificate condition. */
  readonly now?: () => number;
}): BootReadinessSnapshot {
  const current = computeBootReadinessSnapshot({
    bootId: input.snapshot.bootId,
    ...(input.snapshot.overall === 'failed' ? { criticalFailure: true } : {}),
    subsystems: {
      ...input.snapshot.subsystems,
      storage: withWaitingResults(
        input.snapshot.subsystems.storage,
        input.waitingTurnResults ?? { waiting: 0, refusedIn: [] }
      ),
      vault:
        input.vaultHealth === 'available'
          ? readySubsystem()
          : {
              state: 'degraded',
              reasons: [
                {
                  code: input.vaultHealth === 'locked' ? 'vault.locked' : 'vault.unavailable',
                  message: 'Vault-dependent operations are unavailable.',
                  blocks: ['vault.read', 'vault.use', 'secret.inject'],
                },
              ],
            },
      llmGateway: input.llmGatewayAvailable
        ? readySubsystem()
        : {
            state: 'degraded',
            reasons: [
              {
                code: 'llm.gateway_unavailable',
                message:
                  input.llmGatewayUnavailableMessage ??
                  'Gateway supply is unavailable or degraded.',
                blocks: ['llm.inference'],
              },
            ],
          },
    },
  });
  const certificateAware = withNanoHostListenerCertificateReadiness(
    current,
    input.nanoHostListenerCertificateNotAfter,
    input.now ?? Date.now
  );
  return withScopeAdmissionReadiness(
    {
      ...certificateAware,
      acceptingProductWork:
        input.snapshot.acceptingProductWork && certificateAware.acceptingProductWork,
    },
    input.dataRoot
  );
}

/**
 * Creates the startup readiness projection that holds product-work admission until composed
 * modules finish starting.
 *
 * @param snapshot Current boot readiness snapshot.
 * @returns Readiness snapshot with product work admission closed during module start.
 */
export function createStartingReadinessSnapshot(
  snapshot: BootReadinessSnapshot
): BootReadinessSnapshot {
  return {
    ...snapshot,
    acceptingProductWork: false,
    overall: snapshot.overall === 'failed' ? 'failed' : 'degraded',
    subsystems: {
      ...snapshot.subsystems,
      scheduler: {
        state: snapshot.subsystems.scheduler.state === 'failed' ? 'failed' : 'degraded',
        reasons: [
          ...snapshot.subsystems.scheduler.reasons,
          {
            code: 'startup.in_progress',
            message: 'NanoCore is starting. Try again in a moment.',
            blocks: ['product_work'],
          },
        ],
      },
    },
  };
}

/** Reports whether composed modules are still running their startup work. */
export function isStartupInProgress(snapshot: BootReadinessSnapshot): boolean {
  return snapshot.subsystems.scheduler.reasons.some(
    (reason) => reason.code === 'startup.in_progress'
  );
}

/**
 * Creates the shutdown readiness projection that stops product-work admission.
 *
 * @param snapshot Current boot readiness snapshot.
 * @returns Readiness snapshot with product work admission closed.
 */
export function createShutdownReadinessSnapshot(
  snapshot: BootReadinessSnapshot
): BootReadinessSnapshot {
  return {
    ...snapshot,
    acceptingProductWork: false,
    overall: snapshot.overall === 'failed' ? 'failed' : 'degraded',
    subsystems: {
      ...snapshot.subsystems,
      scheduler: {
        state: snapshot.subsystems.scheduler.state === 'failed' ? 'failed' : 'degraded',
        reasons: [
          ...snapshot.subsystems.scheduler.reasons,
          {
            code: 'shutdown.in_progress',
            message: 'NanoCore is shutting down.',
            blocks: ['product_work'],
          },
        ],
      },
    },
  };
}

/**
 * Creates a ready subsystem state with no degraded reasons.
 *
 * @returns Ready subsystem readiness state.
 */
function readySubsystem(): BootReadinessSnapshot['subsystems']['config'] {
  return { state: 'ready', reasons: [] };
}
