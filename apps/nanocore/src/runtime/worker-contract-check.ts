import {
  canonicalWorkerLiveReport,
  findSupportedWorkerAdapterPair,
  parseWorkerLiveReport,
  recognizedWorkerFeatures,
  WORKER_CONTRACT_V2,
  type WorkerLiveReport,
} from '@openkit/worker-protocol';

/**
 * Typed refusal emitted when a live Worker Shim poll fails the published `openkit-worker-v2`
 * contract, supported adapter pair, required feature, or poll-continuity check (RG-B7).
 */
export class WorkerReleaseIncompatibleError extends Error {
  readonly code = 'worker_release_incompatible' as const;
  readonly status = 409 as const;

  constructor(message = 'Worker live contract does not satisfy openkit-worker-v2 requirements.') {
    super(message);
    this.name = 'WorkerReleaseIncompatibleError';
  }
}

export interface WorkerContractCheckOptions {
  /** Require a specific adapter kind (e.g. `'codex'`) to be reported at a supported native version. */
  readonly requiredAdapterKind?: string | undefined;
  /** Require every listed optional feature to be reported on the matched supported adapter. */
  readonly requiredFeatures?: readonly string[] | undefined;
  /** Require the canonical live report to match a prior accepted poll on the same Worker. */
  readonly previousCanonicalReport?: string | undefined;
}

/**
 * Fails closed unless the live Worker Shim reports a valid `openkit-worker-v2` contract with at
 * least one Core-supported `(kind, nativeVersion)` adapter pair, satisfies any required adapter
 * and feature constraints, and preserves continuity against any prior accepted poll (RG-B7).
 */
export function requireCompatibleWorkerContract(
  observed: unknown,
  options?: WorkerContractCheckOptions
): WorkerLiveReport {
  const parsed = parseWorkerLiveReport(observed);
  if (!parsed || parsed.contract !== WORKER_CONTRACT_V2) {
    throw new WorkerReleaseIncompatibleError();
  }
  const supported = parsed.adapters.filter(
    (adapter) => findSupportedWorkerAdapterPair(adapter.kind, adapter.nativeVersion) !== undefined
  );
  if (supported.length === 0) {
    throw new WorkerReleaseIncompatibleError(
      'Worker live report contains no Core-supported adapter version pair.'
    );
  }
  if (options?.requiredAdapterKind !== undefined) {
    const matched = supported.find((adapter) => adapter.kind === options.requiredAdapterKind);
    if (!matched) {
      throw new WorkerReleaseIncompatibleError(
        `Worker live report does not include a supported ${options.requiredAdapterKind} adapter.`
      );
    }
    if (options.requiredFeatures && options.requiredFeatures.length > 0) {
      const recognized = new Set<string>(recognizedWorkerFeatures(matched.features));
      for (const feature of options.requiredFeatures) {
        if (!recognized.has(feature)) {
          throw new WorkerReleaseIncompatibleError(
            `Worker adapter ${matched.kind}@${matched.nativeVersion} lacks required feature ${feature}.`
          );
        }
      }
    }
  } else if (options?.requiredFeatures && options.requiredFeatures.length > 0) {
    const hasMatch = supported.some((adapter) => {
      const recognized = new Set<string>(recognizedWorkerFeatures(adapter.features));
      return options.requiredFeatures!.every((feature) => recognized.has(feature));
    });
    if (!hasMatch) {
      throw new WorkerReleaseIncompatibleError(
        'Worker live report lacks required optional features on any supported adapter.'
      );
    }
  }
  if (
    options?.previousCanonicalReport !== undefined &&
    canonicalWorkerLiveReport(parsed) !== options.previousCanonicalReport
  ) {
    throw new WorkerReleaseIncompatibleError('Worker live contract report drifted across polls.');
  }
  return parsed;
}
