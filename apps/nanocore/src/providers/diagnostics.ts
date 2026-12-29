import type { GatewayConfig } from '@openkit/config-schema';
import type {
  ProviderProfileDiagnostic,
  ProviderProfileLoadResult,
} from '../config/providers-loader.js';
import { findConfiguredModelsMissingKnownContext } from '../llm/logical-models.js';
import { ProviderRegistry, type ProviderRegistrySummary } from './registry.js';

/**
 * Provider diagnostics code produced after loading provider profiles or projecting active models.
 */
export type ProviderDiagnosticCode =
  | ProviderProfileDiagnostic['code']
  | 'provider.unknown_model_context';

/**
 * Provider diagnostics status.
 */
export type ProviderDiagnosticStatus = 'ready' | 'degraded' | 'blocked' | 'disabled' | 'unknown';

/**
 * Redacted provider diagnostic summary.
 */
export interface ProviderDiagnosticSummary {
  /** Stable diagnostic code. */
  code: ProviderDiagnosticCode;
  /** Human-readable diagnostic message. */
  message: string;
  /** Provider id associated with the diagnostic, when known. */
  profileId?: string;
  /** Redacted source file path. */
  source: string;
  /** Readiness status represented by this diagnostic. */
  status: ProviderDiagnosticStatus;
}

/**
 * Provider diagnostics payload for app diagnostics.
 */
export interface ProviderDiagnosticsSnapshot {
  /** Redacted provider profile summaries. */
  redactedSnapshot: ProviderRegistrySummary[];
  /** Blocking or degraded diagnostics. */
  summaries: ProviderDiagnosticSummary[];
}

/**
 * Produces readiness diagnostics and a redacted provider snapshot.
 *
 * @param loadResult Provider profile load result.
 * @returns Redacted diagnostics payload.
 */
export function createProviderDiagnostics(
  loadResult: ProviderProfileLoadResult
): ProviderDiagnosticsSnapshot {
  const registry = new ProviderRegistry(loadResult.profiles);
  const summaries: ProviderDiagnosticSummary[] = [
    ...loadResult.diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      message: diagnostic.message,
      ...(diagnostic.profileId ? { profileId: diagnostic.profileId } : {}),
      source: redactPath(diagnostic.path),
      status: 'blocked' as const,
    })),
  ];

  return {
    redactedSnapshot: registry.summarize(),
    summaries,
  };
}

/**
 * Projects non-blocking degraded diagnostics for configured chat models lacking a sourced positive
 * context limit.
 *
 * Uses the single `findConfiguredModelsMissingKnownContext` rule so transcription-only and
 * sherpa-onnx-asr models stay exempt and live projections never go stale across standing updates.
 *
 * @param providerRegistry Active provider registry.
 * @param gatewayConfig Active Gateway configuration used to exempt transcription-only models.
 * @returns Model-specific degraded provider diagnostics.
 */
export function createMissingModelContextDiagnostics(
  providerRegistry: ProviderRegistry,
  gatewayConfig?: Pick<GatewayConfig, 'logicalModels' | 'transcription'>
): ProviderDiagnosticSummary[] {
  return findConfiguredModelsMissingKnownContext(providerRegistry, gatewayConfig).map(
    (missing) => ({
      code: 'provider.unknown_model_context',
      message: missing.message,
      profileId: missing.providerProfileId,
      source: `provider/${missing.providerProfileId}/${missing.providerModel}`,
      status: 'degraded',
    })
  );
}

/**
 * Removes local directory details from a diagnostics source path.
 *
 * @param path Source path.
 * @returns Redacted source path.
 */
function redactPath(path: string): string {
  const marker = 'config/providers/';
  const index = path.lastIndexOf(marker);

  return index >= 0 ? path.slice(index) : (path.split('/').at(-1) ?? path);
}
