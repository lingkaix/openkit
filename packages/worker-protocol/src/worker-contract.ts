import { z } from 'zod';
import type { ReleaseAdapterKind } from './release-adapter-kinds.js';

/** Published Worker image and live-endpoint contract identifier (v2). */
export const WORKER_CONTRACT_V2 = 'openkit-worker-v2' as const;

/** OCI image label declaring the Worker contract identifier. */
export const WORKER_CONTRACT_LABEL = 'org.openkit.worker.contract' as const;

/** Optional live-steering capability identifier carried in a Worker live report. */
export const WORKER_LIVE_STEER_FEATURE = 'turn.steer' as const;

/** Recognized optional Worker adapter features. Unknown optional entries are ignored. */
export const WORKER_KNOWN_OPTIONAL_FEATURES = [WORKER_LIVE_STEER_FEATURE] as const;

/** One recognized optional Worker adapter feature. */
export type WorkerOptionalFeature = (typeof WORKER_KNOWN_OPTIONAL_FEATURES)[number];

/** Maximum serialized UTF-8 bytes allowed for one Worker live report. */
export const WORKER_LIVE_REPORT_MAX_BYTES = 8192;

/** Maximum adapter entries allowed in one Worker live report. */
export const WORKER_LIVE_REPORT_MAX_ADAPTERS = 16;

/** Maximum feature entries allowed per adapter in one Worker live report. */
export const WORKER_LIVE_REPORT_MAX_FEATURES = 32;

/** Maximum required-feature entries allowed when checking fail-closed unknown requirements. */
export const WORKER_LIVE_REPORT_MAX_REQUIRED_FEATURES = 32;

/** One Core-supported adapter pair derived from `containers/worker-runtimes/versions.json`. */
export interface SupportedWorkerAdapterPair {
  readonly kind: ReleaseAdapterKind;
  readonly nativeVersion: string;
  readonly features: readonly WorkerOptionalFeature[];
}

/**
 * Core's single admission table for supported Worker adapter pairs and qualified optional features.
 * Matches the tested pairs in `containers/worker-runtimes/versions.json`:
 * Codex 0.180.0 (live steer), OpenCode 2.4.3, Pi 1.11.0 (live steer).
 */
export const WORKER_SUPPORTED_ADAPTER_PAIRS: readonly SupportedWorkerAdapterPair[] = Object.freeze([
  Object.freeze({
    kind: 'codex',
    nativeVersion: '0.180.0',
    features: Object.freeze([WORKER_LIVE_STEER_FEATURE]),
  }),
  Object.freeze({
    kind: 'opencode',
    nativeVersion: '2.4.3',
    features: Object.freeze([]),
  }),
  Object.freeze({
    kind: 'pi',
    nativeVersion: '1.11.0',
    features: Object.freeze([WORKER_LIVE_STEER_FEATURE]),
  }),
]);

/** Bounded contract identifier without control characters. */
export const WorkerContractIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9._-]{0,127}$/);

/** Bounded adapter kind identifier without control characters. */
export const WorkerReportAdapterKindSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);

/** Bounded concrete native version string observed by the adapter. */
export const WorkerReportNativeVersionSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/);

/** Bounded optional feature token reported by a Worker adapter. */
export const WorkerReportFeatureSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9._-]{0,127}$/);

/** Recognized required feature set for v2 reports (empty; unknown entries fail closed). */
const RECOGNIZED_REPORT_REQUIRED_FEATURES = new Set<string>();

const WorkerReportRequiredFeaturesSchema = z
  .array(WorkerReportFeatureSchema)
  .max(WORKER_LIVE_REPORT_MAX_REQUIRED_FEATURES)
  .superRefine((entries, ctx) => {
    for (const [index, entry] of entries.entries()) {
      if (!RECOGNIZED_REPORT_REQUIRED_FEATURES.has(entry)) {
        ctx.addIssue({
          code: 'custom',
          path: [index],
          message: 'Unknown required feature is refused.',
        });
      }
    }
  });

/** Strict producer schema for one runnable adapter entry in a Worker live report. */
export const WorkerLiveReportAdapterEmissionSchema = z
  .object({
    kind: WorkerReportAdapterKindSchema,
    nativeVersion: WorkerReportNativeVersionSchema,
    features: z
      .array(WorkerReportFeatureSchema)
      .max(WORKER_LIVE_REPORT_MAX_FEATURES)
      .superRefine((features, ctx) => {
        const seen = new Set<string>();
        for (const [index, feature] of features.entries()) {
          if (seen.has(feature)) {
            ctx.addIssue({
              code: 'custom',
              path: [index],
              message: 'Duplicate adapter feature entry.',
            });
          }
          seen.add(feature);
        }
      }),
  })
  .strict();

/** Strict producer schema for a Worker Shim live report emitted on every full poll. */
export const WorkerLiveReportEmissionSchema = z
  .object({
    contract: WorkerContractIdSchema,
    adapters: z
      .array(WorkerLiveReportAdapterEmissionSchema)
      .max(WORKER_LIVE_REPORT_MAX_ADAPTERS)
      .superRefine((adapters, ctx) => {
        const seen = new Set<string>();
        for (const [index, adapter] of adapters.entries()) {
          if (seen.has(adapter.kind)) {
            ctx.addIssue({
              code: 'custom',
              path: [index, 'kind'],
              message: 'Duplicate adapter kind in live report.',
            });
          }
          seen.add(adapter.kind);
        }
      }),
  })
  .strict();

/**
 * Reader schema for a Worker live report at Core admission.
 * Ignores unknown optional object fields and unknown optional adapter feature tokens;
 * refuses malformed required fields, duplicate kinds, authority fields, and unknown `requiredFeatures`.
 */
export const WorkerLiveReportAdapterReaderSchema = WorkerLiveReportAdapterEmissionSchema.extend({
  requiredFeatures: WorkerReportRequiredFeaturesSchema.optional(),
  actor: z.never().optional(),
  responsibleUserId: z.never().optional(),
})
  .strip()
  .transform(({ kind, nativeVersion, features }) => ({
    kind,
    nativeVersion,
    features,
  }));

/** Reader schema for a Worker live report with fail-closed required-feature and authority guards. */
export const WorkerLiveReportReaderSchema = z
  .object({
    contract: WorkerContractIdSchema,
    adapters: z
      .array(WorkerLiveReportAdapterReaderSchema)
      .max(WORKER_LIVE_REPORT_MAX_ADAPTERS)
      .superRefine((adapters, ctx) => {
        const seen = new Set<string>();
        for (const [index, adapter] of adapters.entries()) {
          if (seen.has(adapter.kind)) {
            ctx.addIssue({
              code: 'custom',
              path: [index, 'kind'],
              message: 'Duplicate adapter kind in live report.',
            });
          }
          seen.add(adapter.kind);
        }
      }),
    requiredFeatures: WorkerReportRequiredFeaturesSchema.optional(),
    actor: z.never().optional(),
    responsibleUserId: z.never().optional(),
  })
  .strip()
  .transform(({ contract, adapters }) => ({ contract, adapters }));

/** One validated adapter entry reported by a live Worker Shim endpoint. */
export type WorkerLiveReportAdapter = Readonly<{
  readonly kind: string;
  readonly nativeVersion: string;
  readonly features: readonly string[];
}>;

/** Validated live report emitted by a Worker Shim endpoint on every full poll. */
export type WorkerLiveReport = Readonly<{
  readonly contract: string;
  readonly adapters: readonly WorkerLiveReportAdapter[];
}>;

/** Parses and bounds an untrusted live report without exposing peer input in diagnostics. */
export function parseWorkerLiveReport(observed: unknown): WorkerLiveReport | null {
  if (!observed || typeof observed !== 'object' || Array.isArray(observed)) return null;
  let serialized: string;
  try {
    serialized = JSON.stringify(observed);
  } catch {
    return null;
  }
  if (Buffer.byteLength(serialized, 'utf8') > WORKER_LIVE_REPORT_MAX_BYTES) return null;
  const parsed = WorkerLiveReportReaderSchema.safeParse(observed);
  return parsed.success ? parsed.data : null;
}

/** Deterministic canonical JSON key for comparing live reports across polls and reconnects. */
export function canonicalWorkerLiveReport(report: WorkerLiveReport): string {
  const adapters = [...report.adapters]
    .map((adapter) => ({
      kind: adapter.kind,
      nativeVersion: adapter.nativeVersion,
      features: [...adapter.features].sort(),
    }))
    .sort((left, right) => (left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0));
  return JSON.stringify({ contract: report.contract, adapters });
}

/** Finds the Core-supported adapter pair for a concrete `(kind, nativeVersion)` observation. */
export function findSupportedWorkerAdapterPair(
  kind: string,
  nativeVersion: string
): SupportedWorkerAdapterPair | undefined {
  return WORKER_SUPPORTED_ADAPTER_PAIRS.find(
    (pair) => pair.kind === kind && pair.nativeVersion === nativeVersion
  );
}

/** Returns only recognized optional features from a reported feature list. */
export function recognizedWorkerFeatures(features: readonly string[]): WorkerOptionalFeature[] {
  const known = new Set<string>(WORKER_KNOWN_OPTIONAL_FEATURES);
  return features.filter((feature): feature is WorkerOptionalFeature => known.has(feature));
}
