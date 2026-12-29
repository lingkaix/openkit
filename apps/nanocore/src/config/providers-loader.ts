import {
  type ProviderProfile as LogicalProviderProfile,
  ProviderProfileSchema,
} from '@openkit/config-schema';

/** Provenance of a known effective metadata leaf; absent leaves have no source. */
export type ModelMetadataSource = 'upstream-snapshot' | 'deployment-extension' | 'profile-override';

/** Loaded profile with non-authoring provenance retained alongside composed metadata. */
export type ProviderProfile = LogicalProviderProfile & {
  /** Exact model/leaf provenance for deployment and profile inputs; never persisted. */
  modelMetadataSources?: Record<string, Record<string, ModelMetadataSource>>;
};
export { ProviderProfileSchema };

/**
 * Provider loader diagnostic.
 */
export interface ProviderProfileDiagnostic {
  /** Stable diagnostic code. */
  code:
    | 'provider.duplicate_id'
    | 'provider.invalid_profile'
    | 'provider.unknown_required_extension';
  /** File path that produced the diagnostic. */
  path: string;
  /** Profile id, when it could be read. */
  profileId?: string | undefined;
  /** Human-readable diagnostic message. */
  message: string;
  /** Diagnostic severity. */
  severity: 'error';
}

/**
 * Provider profile load result.
 */
export interface ProviderProfileLoadResult {
  /** Loaded provider profiles. */
  profiles: ProviderProfile[];
  /** Blocking diagnostics discovered while loading profiles. */
  diagnostics: ProviderProfileDiagnostic[];
}
