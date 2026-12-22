import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AuthoredProviderProfileSchema,
  type ProviderProfile as LogicalProviderProfile,
  type ModelCatalog,
  ProviderProfileSchema,
} from '@openkit/config-schema';
import { readRetainedV1 } from '@openkit/protocol';
import { z } from 'zod';
import { builtinLocalProfiles } from '../local-ai/profiles.js';
import { parseJsoncObject } from './jsonc.js';
import { extendProviderModelMetadata, loadModelCatalog } from './model-catalog.js';
import { type UnknownConfigKey, unknownConfigKeys } from './unknown-config-keys.js';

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

/** Parses pre-read provider profile entries without touching the filesystem. */
export function parseProviderProfilesFromEntries(
  entries: readonly { readonly path: string; readonly content: string }[],
  modelCatalog: ModelCatalog,
  reportUnknownKey?: (key: UnknownConfigKey, path: string) => void
): ProviderProfileLoadResult {
  const result: ProviderProfileLoadResult = { profiles: [], diagnostics: [] };
  const duplicateIds = new Set<string>();

  for (const { path, content } of entries) {
    const parsed = parseJsoncObject(content, path);
    let profileResult: ReturnType<typeof AuthoredProviderProfileSchema.safeParse>;
    try {
      profileResult = readRetainedV1(parsed, (record) =>
        AuthoredProviderProfileSchema.safeParse(record)
      );
    } catch {
      result.diagnostics.push({
        code: 'provider.invalid_profile',
        message: 'Unsupported retained record format.',
        path,
        profileId: readProfileId(parsed),
        severity: 'error',
      });
      continue;
    }

    if (!profileResult.success) {
      result.diagnostics.push({
        code: 'provider.invalid_profile',
        message: z.prettifyError(profileResult.error),
        path,
        profileId: readProfileId(parsed),
        severity: 'error',
      });
      continue;
    }

    for (const key of unknownConfigKeys('provider', parsed, profileResult.data)) {
      reportUnknownKey?.(key, path);
    }

    const profile = applyRequiredExtensionDiagnostics(
      ProviderProfileSchema.parse(profileResult.data),
      path,
      result.diagnostics
    );

    const existingIndex = result.profiles.findIndex((candidate) => candidate.id === profile.id);
    if (existingIndex >= 0) {
      result.profiles.splice(existingIndex, 1);
      duplicateIds.add(profile.id);
      result.diagnostics.push({
        code: 'provider.duplicate_id',
        message: `Duplicate provider profile id: ${profile.id}.`,
        path,
        profileId: profile.id,
        severity: 'error',
      });
      continue;
    }
    if (duplicateIds.has(profile.id)) {
      continue;
    }

    result.profiles.push(extendProviderModelMetadata(profile, modelCatalog));
  }

  return composeBuiltinLocalProfiles(result);
}

/**
 * Loads every provider profile under data/config/providers.
 *
 * @param dataRoot Data root to read.
 * @param modelCatalog Validated deployment metadata; loaded from disk when omitted.
 * @param reportUnknownKey Optional existing configuration-warning sink for discarded keys.
 * @returns Loaded profiles and diagnostics.
 */
export function loadProviderProfiles(
  dataRoot: string,
  modelCatalog: ModelCatalog = loadModelCatalog(dataRoot),
  reportUnknownKey?: (key: UnknownConfigKey, path: string) => void
): ProviderProfileLoadResult {
  const providersRoot = join(dataRoot, 'config', 'providers');
  if (!existsSync(providersRoot)) {
    return composeBuiltinLocalProfiles({ profiles: [], diagnostics: [] });
  }
  const entries = readdirSync(providersRoot)
    .filter((fileName) => fileName.endsWith('.provider.jsonc'))
    .sort()
    .map((fileName) => {
      const path = join(providersRoot, fileName);
      return { path, content: readFileSync(path, 'utf8') };
    });
  return parseProviderProfilesFromEntries(entries, modelCatalog, reportUnknownKey);
}

/** Adds the inert built-in profiles when those ids were not loaded from disk. */
function composeBuiltinLocalProfiles(result: ProviderProfileLoadResult): ProviderProfileLoadResult {
  const present = new Set(result.profiles.map((profile) => profile.id));
  for (const profile of builtinLocalProfiles()) {
    if (!present.has(profile.id)) result.profiles.push(profile);
  }
  return result;
}

/**
 * Applies readiness blocking diagnostics for unknown required extensions.
 *
 * @param profile Parsed provider profile.
 * @param path Source file path.
 * @param diagnostics Diagnostics collection to append to.
 * @returns Profile with readiness blocked when needed.
 */
function applyRequiredExtensionDiagnostics(
  profile: ProviderProfile,
  path: string,
  diagnostics: ProviderProfileDiagnostic[]
): ProviderProfile {
  const requiredExtension = Object.entries(profile.extensions ?? {}).find(([, value]) =>
    isRequiredExtension(value)
  );

  if (!requiredExtension) {
    return profile;
  }

  const [name] = requiredExtension;
  const message = `Unknown required extension section: ${name}`;

  diagnostics.push({
    code: 'provider.unknown_required_extension',
    message,
    path,
    profileId: profile.id,
    severity: 'error',
  });

  return {
    ...profile,
    readiness: {
      message,
      status: 'blocked',
    },
  };
}

/**
 * Checks whether an extension declares itself required.
 *
 * @param value Extension payload.
 * @returns True when the extension is required.
 */
function isRequiredExtension(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'required' in value &&
    (value as { required?: unknown }).required === true
  );
}

/**
 * Reads a profile id from an arbitrary parsed object.
 *
 * @param value Parsed profile candidate.
 * @returns Profile id, when present.
 */
function readProfileId(value: unknown): string | undefined {
  return typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof (value as { id?: unknown }).id === 'string'
    ? (value as { id: string }).id
    : undefined;
}
