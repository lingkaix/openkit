import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  canonicalJsonText,
  isEntityId,
  type KnowledgeOwnerScope,
  KnowledgeOwnerScopeSchema,
  parseReferenceScope,
  parseReferenceUri,
  ReferenceUriSchema,
} from '@openkit/protocol';
import { type Document, isMap, isScalar, isSeq, parseDocument } from 'yaml';

import { NotebookError } from './notebook-error.js';

export const OKF_SNAPSHOT_ID = 'docs/okf-spec-v0.3-snapshot.md#v0.3';
/** Accepted governed profile for OKF v0.3 complete notebook ownership and Git content history. */
export const OPENKIT_KNOWLEDGE_PROFILE_VERSION = 'openkit-knowledge-profile-v2';
/** Default schema identity for User, Workspace and Server notebooks (OKF v0.3). */
export const DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION = 'openkit-scope-knowledge-schema-v2';

/** Required semantics for every scoped notebook page (unchanged meaning, retained at v1). */
export const REQUIRED_SCOPED_KNOWLEDGE_FEATURES = [
  'openkit.knowledge-owner-scope.v1',
  'openkit.knowledge-git-notebook.v1',
] as const;

/** Optional required feature carried by Workspace notebook pages scoped to one Goal (fail-closed on older readers). */
export const GOAL_SCOPED_KNOWLEDGE_FEATURE = 'openkit.knowledge-goal-scope.v1';

const SUPPORTED_SCOPED_KNOWLEDGE_FEATURES = [
  ...REQUIRED_SCOPED_KNOWLEDGE_FEATURES,
  GOAL_SCOPED_KNOWLEDGE_FEATURE,
] as const;

/**
 * Single constant table for every OpenKit-only frontmatter extension key (OKF 0.3 section 4.1).
 *
 * Every OpenKit reader, writer, remint helper and validator imports key names from here so the
 * profile stays synchronized with Omni and the stored-format specification in one place.
 */
export const OKF_PROFILE_KEYS = {
  schemaVersion: 'x-openkit-schema-version',
  scope: 'x-openkit-scope',
  goalId: 'x-openkit-goal-id',
  requiredFeatures: 'x-openkit-required-features',
  sensitivity: 'x-openkit-sensitivity',
  reviewState: 'x-openkit-review-state',
  freshness: 'x-openkit-freshness',
  appliesTo: 'x-openkit-applies-to',
  basis: 'x-openkit-basis',
  lastCheckedAt: 'x-openkit-last-checked-at',
  confidence: 'x-openkit-confidence',
  conflictStatus: 'x-openkit-conflict-status',
  subjectRefs: 'x-openkit-subject-refs',
  source: 'x-openkit-source',
} as const;

const RESERVED_MARKDOWN_FILES = new Set(['index.md', 'log.md']);
const OKF_VERSION_PATTERN = /^\d+\.\d+$/;
const ISO_8601_OFFSET_DATETIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const SECRET_FIELD_PATTERN =
  /(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|private[_-]?key|secret|token)/i;

const OPENKIT_BASE_TYPES = new Set([
  'SourceSummary',
  'KnowledgePage',
  'Entity',
  'Topic',
  'Observation',
  'Claim',
  'Decision',
  'Lesson',
  'Proposal',
  'Index',
  'Log',
]);
// Governed domain types extend the scope schema, not the portable OKF base.
const OPENKIT_DOMAIN_TYPES = new Set(['Rule', 'Effect', 'Objective']);
/** Conflict truth is separate from freshness, Review and whole-page lifecycle. */
const KNOWLEDGE_CONFLICT_STATES = new Set(['unresolved', 'resolved']);

/** Portable OKF 0.3 lifecycle statuses. */
export const OKF_STATUS_VALUES = ['draft', 'stable', 'deprecated'] as const;
/** Governed publication-entry labels that have a production writer. */
export const OKF_REVIEW_STATE_VALUES = ['user-authored', 'delegated', 'accepted'] as const;
/** Governed non-date freshness labels; time-based expiry lives in OKF `stale_after`. */
export const OKF_FRESHNESS_VALUES = ['evergreen', 'stale', 'unknown'] as const;

const DEFAULT_STATUS_VALUES: readonly string[] = [...OKF_STATUS_VALUES];
const DEFAULT_REVIEW_STATE_VALUES: readonly string[] = [...OKF_REVIEW_STATE_VALUES];
const DEFAULT_SENSITIVITY_VALUES = ['public', 'normal', 'internal', 'confidential'];
// Restricted is a known denial label; recognizing it does not widen a schema's allowed values.
const KNOWN_SENSITIVITY_VALUES = [...DEFAULT_SENSITIVITY_VALUES, 'restricted'];
const DEFAULT_FRESHNESS_VALUES: readonly string[] = [...OKF_FRESHNESS_VALUES];
const YAML_ALIAS_LIMIT = 50;

const REQUIRED_PROFILE_FIELDS = [
  'type',
  'title',
  'status',
  'sources',
  'generated',
  OKF_PROFILE_KEYS.schemaVersion,
  OKF_PROFILE_KEYS.scope,
  OKF_PROFILE_KEYS.requiredFeatures,
  OKF_PROFILE_KEYS.reviewState,
  OKF_PROFILE_KEYS.sensitivity,
  OKF_PROFILE_KEYS.freshness,
] as const;

const PROFILE_STRING_FIELDS = [
  'type',
  'title',
  'status',
  OKF_PROFILE_KEYS.schemaVersion,
  OKF_PROFILE_KEYS.reviewState,
  OKF_PROFILE_KEYS.sensitivity,
  OKF_PROFILE_KEYS.freshness,
] as const;

/** Initial active schema constraints, serialized without page or source authority. */
export const DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT = [
  `schema_version: ${JSON.stringify(DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION)}`,
  'status: "active"',
  `allowed_types: ${JSON.stringify([...OPENKIT_BASE_TYPES, ...OPENKIT_DOMAIN_TYPES])}`,
  `allowed_statuses: ${JSON.stringify(DEFAULT_STATUS_VALUES)}`,
  `allowed_review_states: ${JSON.stringify(DEFAULT_REVIEW_STATE_VALUES)}`,
  `allowed_sensitivities: ${JSON.stringify(DEFAULT_SENSITIVITY_VALUES)}`,
  `allowed_freshness: ${JSON.stringify(DEFAULT_FRESHNESS_VALUES)}`,
  '',
].join('\n');

const SCOPE_SCHEMA_EXTENSION_POINTS = [
  'allowed_types',
  'allowed_statuses',
  'allowed_review_states',
  'allowed_sensitivities',
  'allowed_freshness',
];
const SCOPE_SCHEMA_REVIEW_REQUIREMENTS = [
  'active_retrieval',
  'required_fields',
  'sensitivity',
  'source_reference_shape',
  'review_rules',
];

/** Builds the product-maintained default only for a genuinely fresh schema at its creation instant. */
export function createDefaultScopeKnowledgeSchemaText(createdAt: string): string {
  return [
    DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT.trimEnd(),
    'maintainer: "OpenKit"',
    `created_at: ${JSON.stringify(createdAt)}`,
    `updated_at: ${JSON.stringify(createdAt)}`,
    `extension_points: ${JSON.stringify(SCOPE_SCHEMA_EXTENSION_POINTS)}`,
    `validation_rules: ${JSON.stringify([OPENKIT_KNOWLEDGE_PROFILE_VERSION])}`,
    `review_requirements: ${JSON.stringify(SCOPE_SCHEMA_REVIEW_REQUIREMENTS)}`,
    '',
  ].join('\n');
}

/** Native YAML value retained from one OKF frontmatter mapping. */
export type OkfFrontmatterValue = unknown;

/** One parsed OKF Markdown document. */
export interface OkfDocument {
  /** Original path used for reserved-file and concept-id checks. */
  path: string;
  /** Bundle-relative concept id derived from the Markdown path. */
  conceptId: string;
  /** Parsed frontmatter fields. */
  frontmatter: Record<string, OkfFrontmatterValue>;
  /** Markdown body after the frontmatter block. */
  body: string;
  /** Whether the file is an OKF reserved filename. */
  reserved: boolean;
}

/** One deterministic validation error. */
export interface KnowledgeValidationError {
  /** Stable error code. */
  code: string;
  /** Field associated with the error, when one exists. */
  field?: string;
  /** Human-readable message for diagnostics. */
  message: string;
}

/** Successful or failed OKF parse result. */
export type ParseOkfDocumentResult =
  | { ok: true; document: OkfDocument; errors: [] }
  | { ok: false; document: OkfDocument | null; errors: KnowledgeValidationError[] };

/** Conformance level reached by a knowledge document. */
export type KnowledgeConformance =
  | 'invalid'
  | 'OKF-compatible'
  | 'OpenKit-profile-valid'
  | 'scope-schema-valid';

/** OpenKit profile validation report for one OKF document. */
export interface KnowledgeProfileValidationReport {
  /** Fixed OKF snapshot used to interpret portable conformance. */
  okfSnapshot: typeof OKF_SNAPSHOT_ID;
  /** OpenKit profile version used for required-field checks. */
  profileVersion: typeof OPENKIT_KNOWLEDGE_PROFILE_VERSION;
  /** Scope schema version used for schema checks, when available. */
  scopeSchemaVersion?: string;
  /** Highest conformance level reached by this report. */
  conformance: KnowledgeConformance;
  /** Validation errors preventing a higher conformance level. */
  errors: KnowledgeValidationError[];
}

/** Active schema constraints shared by governed notebook owners. */
export interface ScopeKnowledgeSchema {
  /** Schema version expected by governed knowledge records. */
  schemaVersion: string;
  /** Declared status of the selected active schema; absent in older retained files. */
  status?: 'active';
  /** Descriptive maintainer, never a permission or native principal binding. */
  maintainer?: string;
  /** Actual creation timestamp when recorded by the schema producer. */
  createdAt?: string;
  /** Actual last-change timestamp when recorded by the schema producer. */
  updatedAt?: string;
  /** Supported declarations that may narrow or extend the existing page constraints. */
  extensionPoints?: readonly string[];
  /** Existing implemented profile rules, not executable user-defined validators. */
  validationRules?: readonly string[];
  /** Required review triggers for schema changes; not a human authorization receipt. */
  reviewRequirements?: readonly string[];
  /** Allowed knowledge page types. */
  allowedTypes: readonly string[];
  /** Allowed lifecycle statuses. */
  allowedStatuses: readonly string[];
  /** Allowed review states. */
  allowedReviewStates: readonly string[];
  /** Allowed sensitivity labels. */
  allowedSensitivities: readonly string[];
  /** Allowed freshness labels. */
  allowedFreshness: readonly string[];
}

/** Successful or failed scope schema parse result. */
export type ParseScopeKnowledgeSchemaResult =
  | { ok: true; schema: ScopeKnowledgeSchema; errors: [] }
  | { ok: false; schema: null; errors: KnowledgeValidationError[] };

/** Default active constraints for governed notebook pages. */
export const DEFAULT_SCOPE_KNOWLEDGE_SCHEMA: ScopeKnowledgeSchema = {
  schemaVersion: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION,
  allowedTypes: [...OPENKIT_BASE_TYPES, ...OPENKIT_DOMAIN_TYPES],
  allowedStatuses: DEFAULT_STATUS_VALUES,
  allowedReviewStates: DEFAULT_REVIEW_STATE_VALUES,
  allowedSensitivities: DEFAULT_SENSITIVITY_VALUES,
  allowedFreshness: DEFAULT_FRESHNESS_VALUES,
};

/** Product-safe failure raised when candidate Knowledge Page bytes do not validate. */
export class KnowledgePageValidationError extends Error {
  /** Stable public API error code. */
  public readonly code = 'invalid_request';
  /** HTTP status for invalid candidate bytes. */
  public readonly status = 400;

  /** Creates one bounded Knowledge Page validation failure. */
  public constructor() {
    super('Knowledge Page validation failed.');
    this.name = 'KnowledgePageValidationError';
  }
}

/**
 * Parses an OKF 0.3 timestamp (RFC 3339 date-time with explicit offset or date-only `YYYY-MM-DD`,
 * interpreted as `00:00:00Z` per section 5) into epoch milliseconds, or returns null when invalid.
 */
export function parseOkfTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  if (isIsoDate(value)) {
    const ms = Date.parse(`${value}T00:00:00.000Z`);
    return Number.isNaN(ms) ? null : ms;
  }
  if (!ISO_8601_OFFSET_DATETIME_PATTERN.test(value)) return null;
  const datePart = value.slice(0, 10);
  if (!isIsoDate(datePart)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** Reports whether a value is a valid OKF 0.3 RFC 3339 date-time (with offset) or date-only string. */
export function isOkfTimestamp(value: unknown): value is string {
  return parseOkfTimestampMs(value) !== null;
}

/** Extracts `sources[].resource` references from OKF 0.3 frontmatter (accepting a bare mapping per section 11.2). */
export function extractOkfSourceReferences(document: OkfDocument): string[] | null {
  const raw = document.frontmatter.sources;
  if (raw === undefined || raw === null) return null;
  const entries = isPlainRecord(raw) ? [raw] : Array.isArray(raw) ? raw : null;
  if (!entries) return null;
  const references: string[] = [];
  for (const entry of entries) {
    if (!isPlainRecord(entry) || !nonEmptyString(entry.resource)) return null;
    references.push(entry.resource);
  }
  return references;
}

/**
 * Rewrites `sources[].resource` entries while retaining every known optional key (`id`, `title`,
 * `author`, `usage_count`, `last_modified`) and every unknown extension key inside each entry.
 */
export function rewriteOkfSources(
  rawSources: unknown,
  rewrite: (resource: string) => string
): unknown {
  if (isPlainRecord(rawSources) && nonEmptyString(rawSources.resource)) {
    return { ...rawSources, resource: rewrite(rawSources.resource) };
  }
  if (!Array.isArray(rawSources)) return rawSources;
  return rawSources.map((entry) =>
    isPlainRecord(entry) && nonEmptyString(entry.resource)
      ? { ...entry, resource: rewrite(entry.resource) }
      : entry
  );
}

/** Reads valid OKF 0.3 `generated: { by, at }` metadata, or null when absent or invalid. */
export function extractOkfGenerated(
  document: OkfDocument
): { readonly by: string; readonly at: string } | null {
  const raw = document.frontmatter.generated;
  if (!isPlainRecord(raw)) return null;
  if (!nonEmptyString(raw.by) || !isOkfTimestamp(raw.at)) return null;
  return { by: raw.by, at: raw.at };
}

/** Formats the opaque OKF 0.3 `generated.by` identifier owned by Core for an actor (OKF 0.3 section 7). */
export function generatedByForActor(actor: ActorRef): string {
  switch (actor.kind) {
    case 'user':
      return `human:${actor.id}`;
    case 'agent':
      return `agent:${actor.id}`;
    case 'system':
      return 'process:openkit';
    case 'automation':
    case 'integration':
      return `process:${actor.id}`;
  }
}

/**
 * Reports whether an OKF 0.3 page is stale: either `x-openkit-freshness === 'stale'` or
 * `stale_after` is present and `now >= stale_after` (or unparsable, which per OKF 0.3 section 5.5
 * is never treated as fresh).
 */
export function isOkfPageStale(document: OkfDocument, nowMs: number = Date.now()): boolean {
  if (document.frontmatter[OKF_PROFILE_KEYS.freshness] === 'stale') return true;
  const staleAfter = document.frontmatter.stale_after;
  if (staleAfter === undefined || staleAfter === null || staleAfter === '') return false;
  const staleMs = parseOkfTimestampMs(staleAfter);
  if (staleMs === null) return true;
  return nowMs >= staleMs;
}

/** Projects OKF 0.3 `status` + `superseded_by` onto OpenKit's retrieval filter state. */
export function okfPageLifecycleState(
  document: OkfDocument
): 'draft' | 'active' | 'archived' | 'superseded' | null {
  const rawStatus = document.frontmatter.status;
  const status = rawStatus === undefined ? 'stable' : rawStatus;
  if (status === 'draft') return 'draft';
  if (status === 'stable') return 'active';
  if (status === 'deprecated') {
    return nonEmptyString(document.frontmatter.superseded_by) ? 'superseded' : 'archived';
  }
  return null;
}

/**
 * Parses one OKF 0.3 Markdown document using YAML 1.2 core schema, rejecting duplicate keys,
 * custom YAML tags, cyclic aliases, and alias bombs while preserving unknown keys at every level.
 */
export function parseOkfDocument(input: { path: string; content: string }): ParseOkfDocumentResult {
  const reserved = RESERVED_MARKDOWN_FILES.has(normalizedBasename(input.path));
  const conceptId = deriveConceptId(input.path);
  const errors: KnowledgeValidationError[] = [];
  const framing = splitOkfDocument(input.content);

  if (!reserved && framing.frontmatter === null) {
    errors.push({
      code: 'okf.missing_frontmatter',
      message: 'OKF concept documents must start with a YAML frontmatter block.',
    });
    return { ok: false, document: null, errors };
  }
  if (framing.unclosed) {
    errors.push({
      code: 'okf.unclosed_frontmatter',
      message: 'OKF frontmatter blocks must be closed before the Markdown body.',
    });
    return { ok: false, document: null, errors };
  }

  const frontmatter =
    framing.frontmatter === null ? {} : parseYamlMapping(framing.frontmatter, errors).value;
  const document: OkfDocument = {
    path: input.path,
    conceptId,
    frontmatter,
    body: framing.body,
    reserved,
  };

  if (reserved) {
    validateReservedDocument(document, framing.frontmatter !== null, errors);
  } else if (!nonEmptyString(frontmatter.type)) {
    errors.push({
      code: 'okf.missing_type',
      field: 'type',
      message: 'OKF concept documents must include a non-empty type field.',
    });
  }

  return errors.length === 0 ? { ok: true, document, errors: [] } : { ok: false, document, errors };
}

/**
 * Validates one parsed OKF 0.3 document against the OpenKit Knowledge Profile v2.
 *
 * @param document Parsed OKF document.
 * @param expectedOwnerScope Trusted owner to compare with page metadata, when supplied.
 */
export function validateOpenKitKnowledgeProfile(
  document: OkfDocument,
  expectedOwnerScope?: KnowledgeOwnerScope
): KnowledgeProfileValidationReport {
  const errors: KnowledgeValidationError[] = [];

  if (document.reserved) {
    return buildReport('OKF-compatible', errors);
  }

  for (const field of REQUIRED_PROFILE_FIELDS) {
    if (!hasFrontmatterField(document.frontmatter, field)) {
      errors.push({
        code: 'profile.missing_required_field',
        field,
        message: `OpenKit Knowledge Profile requires ${field}.`,
      });
    }
  }

  for (const field of PROFILE_STRING_FIELDS) {
    const value = document.frontmatter[field];
    if (value !== undefined && !nonEmptyString(value)) {
      errors.push({
        code: 'profile.invalid_string_field',
        field,
        message: `OpenKit Knowledge Profile field ${field} must be a non-empty string.`,
      });
    }
  }

  if (
    typeof document.frontmatter.status === 'string' &&
    !DEFAULT_STATUS_VALUES.includes(document.frontmatter.status)
  ) {
    errors.push({
      code: 'profile.invalid_status',
      field: 'status',
      message: 'OpenKit Knowledge Profile field status must be draft, stable, or deprecated.',
    });
  }

  const supersededBy = document.frontmatter.superseded_by;
  if (supersededBy !== undefined && supersededBy !== null && supersededBy !== '') {
    if (!nonEmptyString(supersededBy)) {
      errors.push({
        code: 'profile.invalid_superseded_by',
        field: 'superseded_by',
        message: 'Field superseded_by must be a non-empty path or URI.',
      });
    } else if (document.frontmatter.status !== 'deprecated') {
      errors.push({
        code: 'profile.invalid_superseded_by',
        field: 'superseded_by',
        message: 'Field superseded_by is valid only when status is deprecated.',
      });
    }
  }

  const resource = document.frontmatter.resource;
  if (resource !== undefined && resource !== null && resource !== '' && !nonEmptyString(resource)) {
    errors.push({
      code: 'profile.invalid_string_field',
      field: 'resource',
      message: 'Field resource must be a non-empty string when present.',
    });
  }

  for (const [field, known, code] of [
    [OKF_PROFILE_KEYS.reviewState, DEFAULT_REVIEW_STATE_VALUES, 'profile.invalid_review_state'],
    [OKF_PROFILE_KEYS.sensitivity, KNOWN_SENSITIVITY_VALUES, 'profile.invalid_sensitivity'],
    [OKF_PROFILE_KEYS.freshness, DEFAULT_FRESHNESS_VALUES, 'profile.invalid_freshness'],
  ] as const) {
    const value = document.frontmatter[field];
    if (typeof value === 'string' && !known.includes(value)) {
      errors.push({
        code,
        field,
        message: `OpenKit Knowledge Profile field ${field} has unsupported governance semantics.`,
      });
    }
  }

  if (document.frontmatter.generated !== undefined) {
    const generated = document.frontmatter.generated;
    if (!isPlainRecord(generated) || !nonEmptyString(generated.by)) {
      errors.push({
        code: 'profile.invalid_generated',
        field: 'generated',
        message: 'OKF field generated must be a mapping with non-empty by and timestamp at.',
      });
    } else if (!isOkfTimestamp(generated.at)) {
      errors.push({
        code: 'profile.invalid_timestamp',
        field: 'generated.at',
        message: 'OKF field generated.at must be an RFC 3339 date-time with offset or date-only.',
      });
    }
  }

  const staleAfter = document.frontmatter.stale_after;
  if (staleAfter !== undefined && staleAfter !== null && staleAfter !== '') {
    if (!isOkfTimestamp(staleAfter)) {
      errors.push({
        code: 'profile.invalid_timestamp',
        field: 'stale_after',
        message: 'OKF field stale_after must be an RFC 3339 date-time with offset or date-only.',
      });
    }
  }

  const usageWindow = document.frontmatter.usage_window;
  if (usageWindow !== undefined && usageWindow !== null) {
    if (!isPlainRecord(usageWindow)) {
      errors.push({
        code: 'profile.invalid_usage_window',
        field: 'usage_window',
        message: 'OKF field usage_window must be a mapping.',
      });
    } else {
      for (const bound of ['from', 'to'] as const) {
        const value = usageWindow[bound];
        if (value !== undefined && value !== null && value !== '' && !isOkfTimestamp(value)) {
          errors.push({
            code: 'profile.invalid_timestamp',
            field: `usage_window.${bound}`,
            message: `OKF field usage_window.${bound} must be a valid OKF timestamp.`,
          });
        }
      }
    }
  }

  const verified = document.frontmatter.verified;
  if (verified !== undefined && verified !== null) {
    const entries = isPlainRecord(verified)
      ? [verified]
      : Array.isArray(verified)
        ? verified
        : null;
    if (!entries) {
      errors.push({
        code: 'profile.invalid_verified',
        field: 'verified',
        message: 'OKF field verified must be a verification event or list of events.',
      });
    } else {
      for (const entry of entries) {
        if (!isPlainRecord(entry)) {
          errors.push({
            code: 'profile.invalid_verified',
            field: 'verified',
            message: 'Each OKF verified entry must be a mapping.',
          });
          break;
        }
        if (entry.at !== undefined && entry.at !== null && !isOkfTimestamp(entry.at)) {
          errors.push({
            code: 'profile.invalid_timestamp',
            field: 'verified.at',
            message:
              'OKF field verified[].at must be an RFC 3339 date-time with offset or date-only.',
          });
          break;
        }
      }
    }
  }

  if (document.frontmatter.sources !== undefined) {
    const rawSources = document.frontmatter.sources;
    const entries = isPlainRecord(rawSources)
      ? [rawSources]
      : Array.isArray(rawSources)
        ? rawSources
        : null;
    if (
      !entries ||
      entries.some((entry) => !isPlainRecord(entry) || !nonEmptyString(entry.resource))
    ) {
      errors.push({
        code: 'profile.invalid_sources',
        field: 'sources',
        message:
          'OKF field sources must be a list of mappings each declaring a non-empty resource.',
      });
    } else {
      for (const entry of entries) {
        const lastModified = entry.last_modified;
        if (
          lastModified !== undefined &&
          lastModified !== null &&
          lastModified !== '' &&
          !isOkfTimestamp(lastModified)
        ) {
          errors.push({
            code: 'profile.invalid_timestamp',
            field: 'sources.last_modified',
            message: 'OKF field sources[].last_modified must be a valid OKF timestamp.',
          });
        }
      }
    }
  }

  validateOwnerScope(document.frontmatter[OKF_PROFILE_KEYS.scope], expectedOwnerScope, errors);
  validateRequiredFeatures(
    document.frontmatter[OKF_PROFILE_KEYS.requiredFeatures],
    errors,
    'profile',
    true
  );
  validateGoalScope(document.frontmatter, errors);

  collectSecretLikeErrors(document.frontmatter, errors);

  return buildReport(errors.length === 0 ? 'OpenKit-profile-valid' : 'OKF-compatible', errors);
}

/**
 * Parses the active scope knowledge schema file.
 *
 * @param content Schema file content.
 * @returns Parsed schema or validation errors.
 */
export function parseScopeKnowledgeSchema(content: string): ParseScopeKnowledgeSchemaResult {
  const errors: KnowledgeValidationError[] = [];
  const fields = parseYamlMapping(content, errors).value;
  const schemaVersion = fields.schema_version;
  if (Object.hasOwn(fields, 'requiredFeatures')) {
    validateRequiredFeatures(fields.requiredFeatures, errors, 'scope_schema', false);
  }

  if (!nonEmptyString(schemaVersion)) {
    errors.push({
      code: 'scope_schema.missing_schema_version',
      field: 'schema_version',
      message: 'Scope knowledge schema requires schema_version.',
    });
  } else if (schemaVersion !== DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION) {
    errors.push({
      code: 'scope_schema.version_mismatch',
      field: 'schema_version',
      message: `Scope knowledge schema_version must be ${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION}.`,
    });
  }

  const schema: ScopeKnowledgeSchema = {
    schemaVersion: typeof schemaVersion === 'string' ? schemaVersion : '',
    allowedTypes: readStringList(fields, 'allowed_types', errors),
    allowedStatuses: readStringList(fields, 'allowed_statuses', errors),
    allowedReviewStates: readStringList(fields, 'allowed_review_states', errors),
    allowedSensitivities: readStringList(fields, 'allowed_sensitivities', errors),
    allowedFreshness: readStringList(fields, 'allowed_freshness', errors),
  };

  if (Object.hasOwn(fields, 'status')) {
    if (fields.status === 'active') schema.status = fields.status;
    else
      errors.push({
        code: 'scope_schema.unsupported_governance_value',
        field: 'status',
        message: 'The selected Scope Schema must declare active status.',
      });
  }
  if (Object.hasOwn(fields, 'maintainer')) {
    if (nonEmptyString(fields.maintainer)) schema.maintainer = fields.maintainer;
    else
      errors.push({
        code: 'scope_schema.invalid_metadata',
        field: 'maintainer',
        message: 'Scope Schema maintainer must be a nonempty string.',
      });
  }
  for (const [field, key] of [
    ['created_at', 'createdAt'],
    ['updated_at', 'updatedAt'],
  ] as const) {
    if (!Object.hasOwn(fields, field)) continue;
    const value = fields[field];
    if (nonEmptyString(value) && isMachineReadableTimestamp(value)) schema[key] = value;
    else
      errors.push({
        code: 'scope_schema.invalid_metadata',
        field,
        message: 'Scope Schema timestamps must be machine-readable date-times.',
      });
  }
  for (const [field, key, supported, complete] of [
    ['extension_points', 'extensionPoints', SCOPE_SCHEMA_EXTENSION_POINTS, false],
    ['validation_rules', 'validationRules', [OPENKIT_KNOWLEDGE_PROFILE_VERSION], true],
    ['review_requirements', 'reviewRequirements', SCOPE_SCHEMA_REVIEW_REQUIREMENTS, true],
  ] as const) {
    if (!Object.hasOwn(fields, field)) continue;
    const values = readStringList(fields, field, errors);
    if (
      values.some((value) => !(supported as readonly string[]).includes(value)) ||
      (complete && supported.some((value) => !values.includes(value)))
    )
      errors.push({
        code: 'scope_schema.unsupported_governance_value',
        field,
        message: 'Scope Schema declarations must preserve the implemented governance requirements.',
      });
    schema[key] = values;
  }

  if (schema.allowedTypes.includes('Procedure')) {
    errors.push({
      code: 'scope_schema.procedure_owned_by_skill',
      field: 'allowed_types',
      message: 'Reusable procedures belong in Skills; ScopeSchema cannot admit Procedure pages.',
    });
  }

  for (const [field, values] of [
    ['allowed_types', schema.allowedTypes],
    ['allowed_statuses', schema.allowedStatuses],
    ['allowed_review_states', schema.allowedReviewStates],
    ['allowed_sensitivities', schema.allowedSensitivities],
    ['allowed_freshness', schema.allowedFreshness],
  ] as const) {
    if (values.length === 0) {
      errors.push({
        code: 'scope_schema.empty_allowed_values',
        field,
        message: `Scope knowledge schema field ${field} must include at least one value.`,
      });
    }
  }

  for (const [field, values, known] of [
    ['allowed_statuses', schema.allowedStatuses, DEFAULT_STATUS_VALUES],
    ['allowed_review_states', schema.allowedReviewStates, DEFAULT_REVIEW_STATE_VALUES],
    ['allowed_sensitivities', schema.allowedSensitivities, KNOWN_SENSITIVITY_VALUES],
    ['allowed_freshness', schema.allowedFreshness, DEFAULT_FRESHNESS_VALUES],
  ] as const) {
    if (values.some((value) => !known.includes(value)))
      errors.push({
        code: 'scope_schema.unsupported_governance_value',
        field,
        message:
          'Scope schemas may narrow known governance values, not add new authority semantics.',
      });
  }

  return errors.length === 0
    ? { ok: true, schema, errors: [] }
    : { ok: false, schema: null, errors };
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === b.size && [...a].every((value) => b.has(value));
}

/**
 * Reports whether a parsed Scope Schema has the exact same meaning as the product default schema,
 * ignoring creation/update timestamps, maintainer text, YAML comments, and formatting.
 */
export function isDefaultScopeKnowledgeSchema(schema: ScopeKnowledgeSchema): boolean {
  return (
    schema.schemaVersion === DEFAULT_SCOPE_KNOWLEDGE_SCHEMA.schemaVersion &&
    (schema.status === undefined || schema.status === 'active') &&
    sameStringSet(schema.allowedTypes, DEFAULT_SCOPE_KNOWLEDGE_SCHEMA.allowedTypes) &&
    sameStringSet(schema.allowedStatuses, DEFAULT_SCOPE_KNOWLEDGE_SCHEMA.allowedStatuses) &&
    sameStringSet(schema.allowedReviewStates, DEFAULT_SCOPE_KNOWLEDGE_SCHEMA.allowedReviewStates) &&
    sameStringSet(
      schema.allowedSensitivities,
      DEFAULT_SCOPE_KNOWLEDGE_SCHEMA.allowedSensitivities
    ) &&
    sameStringSet(schema.allowedFreshness, DEFAULT_SCOPE_KNOWLEDGE_SCHEMA.allowedFreshness) &&
    (schema.extensionPoints === undefined ||
      sameStringSet(schema.extensionPoints, SCOPE_SCHEMA_EXTENSION_POINTS)) &&
    (schema.validationRules === undefined ||
      sameStringSet(schema.validationRules, [OPENKIT_KNOWLEDGE_PROFILE_VERSION])) &&
    (schema.reviewRequirements === undefined ||
      sameStringSet(schema.reviewRequirements, SCOPE_SCHEMA_REVIEW_REQUIREMENTS))
  );
}

/**
 * Validates one parsed document against a scope knowledge schema.
 *
 * @param document Parsed OKF document.
 * @param schema Scope schema, or the default schema when omitted.
 * @param expectedOwnerScope Trusted owner to compare with page metadata, when supplied.
 * @returns Scope schema validation report.
 */
export function validateScopeKnowledgeSchema(
  document: OkfDocument,
  schema: ScopeKnowledgeSchema = DEFAULT_SCOPE_KNOWLEDGE_SCHEMA,
  expectedOwnerScope?: KnowledgeOwnerScope
): KnowledgeProfileValidationReport {
  const profile = validateOpenKitKnowledgeProfile(document, expectedOwnerScope);

  if (profile.conformance !== 'OpenKit-profile-valid') {
    return profile;
  }

  const errors: KnowledgeValidationError[] = [];

  if (document.frontmatter.type === 'Procedure') {
    errors.push({
      code: 'scope_schema.procedure_owned_by_skill',
      field: 'type',
      message:
        'Reusable procedures belong in Skills; retain only descriptive context and Skill references in Knowledge.',
    });
  }

  if (
    typeof document.frontmatter.type === 'string' &&
    OPENKIT_DOMAIN_TYPES.has(document.frontmatter.type)
  ) {
    const appliesTo = document.frontmatter[OKF_PROFILE_KEYS.appliesTo];
    if (!Array.isArray(appliesTo) || appliesTo.length === 0 || !appliesTo.every(nonEmptyString)) {
      errors.push({
        code: 'scope_schema.invalid_applies_to',
        field: OKF_PROFILE_KEYS.appliesTo,
        message: `Rule, Effect and Objective pages require ${OKF_PROFILE_KEYS.appliesTo} as a nonempty list of tool or work-step identifiers.`,
      });
    }
  }
  if (document.frontmatter.type === 'Effect') {
    if (!nonEmptyString(document.frontmatter[OKF_PROFILE_KEYS.basis])) {
      errors.push({
        code: 'scope_schema.invalid_effect_basis',
        field: OKF_PROFILE_KEYS.basis,
        message: `Effect pages require a nonempty descriptive ${OKF_PROFILE_KEYS.basis}.`,
      });
    }
    const lastCheckedAt = document.frontmatter[OKF_PROFILE_KEYS.lastCheckedAt];
    if (!nonEmptyString(lastCheckedAt) || !isMachineReadableTimestamp(lastCheckedAt)) {
      errors.push({
        code: 'scope_schema.invalid_effect_last_check',
        field: OKF_PROFILE_KEYS.lastCheckedAt,
        message: `Effect pages require ${OKF_PROFILE_KEYS.lastCheckedAt} as a machine-readable timestamp with an explicit offset.`,
      });
    }
  }

  const factType = document.frontmatter.type;
  if (factType === 'Claim') {
    const confidence = document.frontmatter[OKF_PROFILE_KEYS.confidence];
    if (
      typeof confidence !== 'number' ||
      !Number.isFinite(confidence) ||
      confidence < 0 ||
      confidence > 1
    ) {
      errors.push({
        code: 'scope_schema.invalid_confidence',
        field: OKF_PROFILE_KEYS.confidence,
        message: 'Claim confidence must be a finite number from zero through one.',
      });
    }
  }
  if (factType === 'Claim' || factType === 'Observation') {
    const conflictStatus = document.frontmatter[OKF_PROFILE_KEYS.conflictStatus];
    if (
      conflictStatus !== undefined &&
      (typeof conflictStatus !== 'string' || !KNOWLEDGE_CONFLICT_STATES.has(conflictStatus))
    ) {
      errors.push({
        code: 'scope_schema.invalid_conflict_status',
        field: OKF_PROFILE_KEYS.conflictStatus,
        message: 'A recorded conflict assessment must be unresolved or resolved.',
      });
    }
    if (
      factType === 'Observation' &&
      (conflictStatus !== undefined ||
        document.frontmatter[OKF_PROFILE_KEYS.subjectRefs] !== undefined)
    ) {
      const subjects = document.frontmatter[OKF_PROFILE_KEYS.subjectRefs];
      if (
        !Array.isArray(subjects) ||
        subjects.length === 0 ||
        !subjects.every((reference) => ReferenceUriSchema.safeParse(reference).success)
      ) {
        errors.push({
          code: 'scope_schema.invalid_conflict_subjects',
          field: OKF_PROFILE_KEYS.subjectRefs,
          message:
            'Subject assessments require nonempty canonical reference URIs; the reference owner admits their targets.',
        });
      }
    }
  }

  expectAllowedValue(
    document,
    schema.allowedTypes,
    'type',
    'scope_schema.type_not_allowed',
    errors
  );
  expectAllowedValue(
    document,
    schema.allowedStatuses,
    'status',
    'scope_schema.status_not_allowed',
    errors
  );
  expectAllowedValue(
    document,
    schema.allowedReviewStates,
    OKF_PROFILE_KEYS.reviewState,
    'scope_schema.review_state_not_allowed',
    errors
  );
  expectAllowedValue(
    document,
    schema.allowedSensitivities,
    OKF_PROFILE_KEYS.sensitivity,
    'scope_schema.sensitivity_not_allowed',
    errors
  );
  expectAllowedValue(
    document,
    schema.allowedFreshness,
    OKF_PROFILE_KEYS.freshness,
    'scope_schema.freshness_not_allowed',
    errors
  );

  if (document.frontmatter[OKF_PROFILE_KEYS.schemaVersion] !== schema.schemaVersion) {
    errors.push({
      code: 'scope_schema.version_mismatch',
      field: OKF_PROFILE_KEYS.schemaVersion,
      message: `Knowledge page ${OKF_PROFILE_KEYS.schemaVersion} must match scope schema ${schema.schemaVersion}.`,
    });
  }

  return buildReport(
    errors.length === 0 ? 'scope-schema-valid' : 'OpenKit-profile-valid',
    errors,
    schema.schemaVersion
  );
}

/**
 * Runs the governed Knowledge Page validation pipeline against exact candidate bytes.
 *
 * @param input Candidate bytes, current schema text, and local reference authorities.
 * @returns The highest conformance reached plus bounded validation diagnostics.
 */
export function validateKnowledgePageCandidate(input: {
  /** Canonical path used to derive the candidate page id. */
  path: string;
  /** Exact UTF-8 candidate bytes. */
  content: string;
  /** The same page when it was parsed before, so a later check does not parse it again. */
  document?: OkfDocument;
  /** Current scope schema text, or the default schema when absent. */
  scopeSchemaText?: string;
  /** The same schema when it was read before, for a caller that checks many pages. */
  scopeSchema?: ParseScopeKnowledgeSchemaResult;
  /** Exact owner resolved by trusted operation admission; page metadata grants no permission. */
  expectedOwnerScope?: KnowledgeOwnerScope;
  /** Registered Source ids and digests in the owning scope. */
  registeredSources: ReadonlyMap<string, string | null>;
  /** Knowledge page ids that exist after the candidate write. */
  knowledgeIds: ReadonlySet<string>;
  /** Closed references already verified by their owning authority. */
  resolvedReferences?: ReadonlySet<string>;
  /** Exact page scope supplied by current owner admission, including its retained Knowledge Base. */
  pageScopeId?: string;
}): KnowledgeProfileValidationReport {
  const report = validateKnowledgePageProfile(input);
  if (report.conformance !== 'scope-schema-valid') return report;
  const document =
    input.document ?? parseOkfDocument({ path: input.path, content: input.content }).document;
  if (!document) return report;

  const referenceErrors = knowledgeReferenceErrors(
    document,
    input.registeredSources,
    input.knowledgeIds,
    input.resolvedReferences,
    input.pageScopeId
  );

  return referenceErrors.length === 0 ? report : { ...report, errors: referenceErrors };
}

/** Profile and Scope Schema of one page, without the references that depend on who may read it. */
export function validateKnowledgePageProfile(input: {
  readonly path: string;
  readonly content: string;
  readonly document?: OkfDocument;
  readonly scopeSchemaText?: string;
  readonly scopeSchema?: ParseScopeKnowledgeSchemaResult;
  readonly expectedOwnerScope?: KnowledgeOwnerScope;
}): KnowledgeProfileValidationReport {
  const parsed = input.document
    ? { ok: true as const, document: input.document, errors: [] as [] }
    : parseOkfDocument({ path: input.path, content: input.content });

  if (!parsed.ok) {
    return buildReport('invalid', parsed.errors);
  }

  const profile = validateOpenKitKnowledgeProfile(parsed.document, input.expectedOwnerScope);

  if (profile.conformance !== 'OpenKit-profile-valid') {
    return profile;
  }

  const parsedSchema =
    input.scopeSchema ??
    (input.scopeSchemaText !== undefined
      ? parseScopeKnowledgeSchema(input.scopeSchemaText)
      : { ok: true as const, schema: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA, errors: [] as [] });

  if (!parsedSchema.ok) {
    return buildReport('OpenKit-profile-valid', parsedSchema.errors);
  }

  return validateScopeKnowledgeSchema(
    parsed.document,
    parsedSchema.schema,
    input.expectedOwnerScope
  );
}

/**
 * Reads a required string frontmatter field.
 *
 * @param document Parsed OKF document.
 * @param field Field to read.
 * @returns String value or null.
 */
export function stringFrontmatterField(document: OkfDocument, field: string): string | null {
  const value = document.frontmatter[field];
  return typeof value === 'string' ? value : null;
}

/**
 * Reads one frontmatter field only when every sequence member is a string.
 *
 * @param document Parsed OKF document.
 * @param field Field to read.
 */
export function stringListFrontmatterField(document: OkfDocument, field: string): string[] | null {
  const value = document.frontmatter[field];
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value : null;
}

/**
 * Updates native YAML frontmatter once while retaining unknown metadata (at top level and nested
 * inside untouched fields) and exact body bytes.
 */
export function updateOkfFrontmatter(input: {
  readonly path: string;
  readonly content: string;
  readonly updates: Readonly<Record<string, unknown>>;
  readonly body?: string;
}): string {
  const parsed = parseOkfDocument({ path: input.path, content: input.content });
  const framing = splitOkfDocument(input.content);
  if (!parsed.ok || framing.frontmatter === null || framing.unclosed) {
    throw new Error('OKF frontmatter cannot be updated because the document is invalid.');
  }
  const errors: KnowledgeValidationError[] = [];
  const yaml = parseYamlMapping(framing.frontmatter, errors);
  if (errors.length > 0 || !yaml.document) {
    throw new Error('OKF frontmatter cannot be updated because its YAML mapping is invalid.');
  }
  for (const [field, value] of Object.entries(input.updates)) {
    yaml.document.set(field, value);
  }
  const serialized = yaml.document.toString({ lineWidth: 0 });
  return `---\n${serialized}---\n${input.body ?? framing.body}`;
}

/**
 * Resolves a Page's registered-source citation without granting evidence or retrieval authority.
 *
 * Pins constrain the existing capture's registry digest; malformed pins never fall back to an id.
 * Captured-byte integrity and review proof remain with the acceptance and retrieval owners.
 */
export function resolveRegisteredKnowledgeSourceReference(
  reference: string,
  registeredSources: ReadonlyMap<string, string | null>
): { targetId: string | null; resolved: boolean } {
  const parsed = /^source:([^@]+)(?:@(sha256:[a-f0-9]{64}))?(?![\s\S])/.exec(reference);
  if (!parsed || !isEntityId('ks', parsed[1])) {
    return { targetId: null, resolved: false };
  }
  const targetId = parsed[1]!;
  const expectedDigest = parsed[2];
  return {
    targetId,
    resolved:
      registeredSources.has(targetId) &&
      (expectedDigest === undefined || registeredSources.get(targetId) === expectedDigest),
  };
}

/** Parses a canonical Page source reference only within the exact scope admitted by its owner. */
export function parseKnowledgePageSourceReference(
  reference: string,
  expectedPageScopeId: string | undefined
): ReturnType<typeof parseReferenceUri> {
  const parsed = parseReferenceUri(reference);
  return parsed &&
    parseReferenceScope(parsed.reference.scopeId)?.family === 'page' &&
    parsed.reference.scopeId === expectedPageScopeId
    ? parsed
    : null;
}

/**
 * Validates local and external references declared by one Knowledge Page in OKF 0.3 `sources`.
 */
export function knowledgeReferenceErrors(
  document: OkfDocument,
  registeredSources: ReadonlyMap<string, string | null>,
  knowledgeIds: ReadonlySet<string>,
  resolvedReferences: ReadonlySet<string> = new Set(),
  pageScopeId?: string
): KnowledgeValidationError[] {
  const sourceRefs = extractOkfSourceReferences(document);

  if (sourceRefs === null) {
    return [];
  }

  return sourceRefs.flatMap((reference) => {
    if (reference.startsWith('source:')) {
      return resolveRegisteredKnowledgeSourceReference(reference, registeredSources).resolved
        ? []
        : [referenceError('reference.unresolved_source')];
    }

    if (reference.startsWith('openkit:')) {
      const parsed = parseKnowledgePageSourceReference(reference, pageScopeId);
      return parsed &&
        knowledgeIds.has(parsed.reference.objectId) &&
        (parsed.contentDigest === undefined || resolvedReferences.has(reference))
        ? []
        : [referenceError('reference.unresolved_knowledge')];
    }

    if (reference.startsWith('knowledge:')) {
      return [referenceError('reference.unresolved_knowledge')];
    }

    if (resolvedReferences.has(reference)) {
      return [];
    }

    try {
      const url = new URL(reference);

      return url.protocol === 'http:' || url.protocol === 'https:'
        ? []
        : [referenceError('reference.invalid_external')];
    } catch {
      return [referenceError('reference.invalid_external')];
    }
  });
}

function referenceError(code: string): KnowledgeValidationError {
  return { code, field: 'sources', message: 'Knowledge source reference does not resolve.' };
}

/** Checks complete owner semantics without treating declared ownership as permission. */
function validateOwnerScope(
  value: unknown,
  expectedOwnerScope: KnowledgeOwnerScope | undefined,
  errors: KnowledgeValidationError[]
): void {
  const scope = KnowledgeOwnerScopeSchema.safeParse(value);
  if (!scope.success) {
    errors.push({
      code: 'profile.invalid_scope',
      field: OKF_PROFILE_KEYS.scope,
      message: `Profile v2 ${OKF_PROFILE_KEYS.scope} must identify one complete User, Workspace or Server owner.`,
    });
    return;
  }
  if (expectedOwnerScope === undefined) return;
  const expected = KnowledgeOwnerScopeSchema.safeParse(expectedOwnerScope);
  if (!expected.success || JSON.stringify(scope.data) !== JSON.stringify(expected.data)) {
    errors.push({
      code: 'profile.scope_mismatch',
      field: OKF_PROFILE_KEYS.scope,
      message: 'Page scope must match the owner resolved by current operation admission.',
    });
  }
}

/** Rejects unsupported required semantics while leaving optional metadata inert. */
function validateRequiredFeatures(
  value: unknown,
  errors: KnowledgeValidationError[],
  prefix: 'profile' | 'scope_schema',
  requireScopedFeatures: boolean
): void {
  const field = prefix === 'profile' ? OKF_PROFILE_KEYS.requiredFeatures : 'requiredFeatures';
  if (!Array.isArray(value) || !value.every(nonEmptyString)) {
    errors.push({
      code: `${prefix}.invalid_required_features`,
      field,
      message: 'Required features must be a string array of non-empty feature identifiers.',
    });
    return;
  }
  if (
    value.some((feature) => !SUPPORTED_SCOPED_KNOWLEDGE_FEATURES.some((known) => known === feature))
  ) {
    errors.push({
      code: `${prefix}.unsupported_required_feature`,
      field,
      message: 'Required semantics are not supported by this knowledge reader.',
    });
  }
  if (
    requireScopedFeatures &&
    REQUIRED_SCOPED_KNOWLEDGE_FEATURES.some((feature) => !value.includes(feature))
  ) {
    errors.push({
      code: `${prefix}.missing_required_feature`,
      field,
      message: 'Profile v2 requires scoped ownership and Git notebook semantics.',
    });
  }
}

/**
 * Reads optional single-Goal page scope from an OKF document, failing closed on any partial or
 * malformed declaration so Goal-scoped pages never leak into Workspace-wide queries or other Goals.
 */
export function readGoalScopeFromOkfDocument(
  document: Pick<OkfDocument, 'frontmatter'>
):
  | { readonly kind: 'none' }
  | { readonly kind: 'goal'; readonly goalId: string }
  | { readonly kind: 'invalid' } {
  const features = document.frontmatter[OKF_PROFILE_KEYS.requiredFeatures];
  const hasFeature =
    Array.isArray(features) && features.some((item) => item === GOAL_SCOPED_KNOWLEDGE_FEATURE);
  const rawGoalId = document.frontmatter[OKF_PROFILE_KEYS.goalId];
  const hasGoalId = rawGoalId !== undefined;
  if (!hasFeature && !hasGoalId) return { kind: 'none' };
  if (!hasFeature || !nonEmptyString(rawGoalId)) return { kind: 'invalid' };
  const goalId = rawGoalId.trim();
  if (goalId.length === 0 || goalId.length > 160) return { kind: 'invalid' };
  const ownerScope = KnowledgeOwnerScopeSchema.safeParse(
    document.frontmatter[OKF_PROFILE_KEYS.scope]
  );
  if (!ownerScope.success || ownerScope.data.kind !== 'workspace') return { kind: 'invalid' };
  return { kind: 'goal', goalId };
}

/** Enforces fail-closed single-Goal scope pairing between `x-openkit-goal-id` and `x-openkit-required-features`. */
function validateGoalScope(
  frontmatter: Record<string, OkfFrontmatterValue>,
  errors: KnowledgeValidationError[]
): void {
  const result = readGoalScopeFromOkfDocument({ frontmatter });
  if (result.kind !== 'invalid') return;
  errors.push({
    code: 'profile.invalid_goal_scope',
    field: OKF_PROFILE_KEYS.goalId,
    message: `Goal-scoped Workspace pages require a valid ${OKF_PROFILE_KEYS.goalId}, a Workspace ${OKF_PROFILE_KEYS.scope}, and ${GOAL_SCOPED_KNOWLEDGE_FEATURE} in ${OKF_PROFILE_KEYS.requiredFeatures}.`,
  });
}

function buildReport(
  conformance: KnowledgeConformance,
  errors: KnowledgeValidationError[],
  scopeSchemaVersion?: string
): KnowledgeProfileValidationReport {
  return {
    okfSnapshot: OKF_SNAPSHOT_ID,
    profileVersion: OPENKIT_KNOWLEDGE_PROFILE_VERSION,
    ...(scopeSchemaVersion ? { scopeSchemaVersion } : {}),
    conformance,
    errors,
  };
}

function expectAllowedValue(
  document: OkfDocument,
  allowedValues: readonly string[],
  field: string,
  code: string,
  errors: KnowledgeValidationError[]
): void {
  const value = document.frontmatter[field];

  if (typeof value === 'string' && allowedValues.includes(value)) {
    return;
  }

  errors.push({
    code,
    field,
    message: `Scope knowledge schema does not allow the ${field} value.`,
  });
}

function normalizeBundleDocumentPath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '');
}

function deriveConceptId(path: string): string {
  const withoutPrefix = normalizeBundleDocumentPath(path);
  return withoutPrefix.endsWith('.md') ? withoutPrefix.slice(0, -'.md'.length) : withoutPrefix;
}

function normalizedBasename(path: string): string {
  const normalized = path.replaceAll('\\', '/');
  return normalized.split('/').at(-1) ?? normalized;
}

interface OkfDocumentFraming {
  readonly body: string;
  readonly frontmatter: string | null;
  readonly unclosed: boolean;
}

interface ParsedYamlMapping {
  readonly document: Document | null;
  readonly value: Record<string, unknown>;
}

function splitOkfDocument(content: string): OkfDocumentFraming {
  if (!content.startsWith('---\n')) {
    return { body: content, frontmatter: null, unclosed: false };
  }
  const end = content.indexOf('\n---\n', 4);
  if (end === -1) {
    return { body: '', frontmatter: '', unclosed: true };
  }
  return {
    body: content.slice(end + '\n---\n'.length),
    frontmatter: content.slice(4, end),
    unclosed: false,
  };
}

function parseYamlMapping(source: string, errors: KnowledgeValidationError[]): ParsedYamlMapping {
  const document = parseDocument(source, { uniqueKeys: true, schema: 'core' });
  if (document.errors.length > 0) {
    errors.push({
      code: 'okf.invalid_yaml',
      message: 'OKF YAML is invalid.',
    });
    return { document: null, value: {} };
  }
  if (!isMap(document.contents)) {
    errors.push({
      code: 'okf.frontmatter_not_mapping',
      message: 'OKF YAML must contain one mapping.',
    });
    return { document: null, value: {} };
  }
  const errorCount = errors.length;
  validateYamlAst(document.contents, errors);
  if (errors.length > errorCount) {
    return { document: null, value: {} };
  }
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: YAML_ALIAS_LIMIT });
  } catch (error) {
    const aliasLimit = error instanceof Error && /alias count/i.test(error.message);
    errors.push({
      code: aliasLimit ? 'okf.alias_limit' : 'okf.invalid_yaml',
      message: aliasLimit
        ? 'OKF YAML aliases exceed the safe expansion limit.'
        : 'OKF YAML cannot be converted to a native value safely.',
    });
    return { document: null, value: {} };
  }
  if (hasObjectCycle(value)) {
    errors.push({
      code: 'okf.cyclic_frontmatter',
      message: 'OKF YAML must not contain cyclic aliases.',
    });
    return { document: null, value: {} };
  }
  if (!isPlainRecord(value)) {
    errors.push({
      code: 'okf.frontmatter_not_mapping',
      message: 'OKF YAML must contain one mapping.',
    });
    return { document: null, value: {} };
  }
  return { document, value };
}

function validateYamlAst(
  node: unknown,
  errors: KnowledgeValidationError[],
  visited: Set<unknown> = new Set()
): void {
  if (visited.has(node) || !node || typeof node !== 'object') return;
  visited.add(node);
  const tag = (node as { readonly tag?: unknown }).tag;
  if (typeof tag === 'string' && !tag.startsWith('tag:yaml.org,2002:')) {
    errors.push({
      code: 'okf.custom_yaml_tag',
      message: 'OKF YAML must not use custom tags.',
    });
  }
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') {
        errors.push({
          code: 'okf.non_string_key',
          message: 'OKF YAML mappings must use string keys.',
        });
      }
      validateYamlAst(pair.key, errors, visited);
      validateYamlAst(pair.value, errors, visited);
    }
  } else if (isSeq(node)) {
    for (const item of node.items) validateYamlAst(item, errors, visited);
  }
}

function hasObjectCycle(value: unknown, ancestors: Set<object> = new Set()): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (ancestors.has(value)) return true;
  ancestors.add(value);
  const children = Array.isArray(value) ? value : Object.values(value);
  const cyclic = children.some((child) => hasObjectCycle(child, ancestors));
  ancestors.delete(value);
  return cyclic;
}

function validateReservedDocument(
  document: OkfDocument,
  hasFrontmatter: boolean,
  errors: KnowledgeValidationError[]
): void {
  const filename = normalizedBasename(document.path);
  if (filename === 'index.md') {
    const rootIndex = document.conceptId === 'index';
    if (hasFrontmatter) {
      if (!rootIndex) {
        errors.push({
          code: 'okf.reserved_frontmatter',
          message: 'Only the bundle-root index.md may contain frontmatter.',
        });
      } else {
        const okfVersion = document.frontmatter.okf_version;
        if (
          okfVersion !== undefined &&
          (typeof okfVersion !== 'string' || !OKF_VERSION_PATTERN.test(okfVersion))
        ) {
          errors.push({
            code: 'okf.invalid_index_frontmatter',
            field: 'okf_version',
            message: 'Bundle-root index.md okf_version must be a <major>.<minor> version string.',
          });
        }
        for (const metaField of ['title', 'description', 'license'] as const) {
          const val = document.frontmatter[metaField];
          if (val !== undefined && val !== null && typeof val !== 'string') {
            errors.push({
              code: 'okf.invalid_index_frontmatter',
              field: metaField,
              message: `Bundle-root index.md ${metaField} must be a string.`,
            });
          }
        }
      }
    }
    if (!/^#{1,6}\s+\S.*$/m.test(document.body)) {
      errors.push({
        code: 'okf.invalid_index_structure',
        message: 'OKF index.md must contain at least one section heading.',
      });
    }
    return;
  }

  if (hasFrontmatter) {
    errors.push({
      code: 'okf.reserved_frontmatter',
      message: 'OKF log.md files must not contain frontmatter.',
    });
  }
  const logSections: Array<{ date: string; hasEntry: boolean }> = [];
  for (const line of document.body.split('\n')) {
    const dateHeading = /^##\s+(.+)$/.exec(line);
    if (dateHeading) {
      logSections.push({ date: dateHeading[1] ?? '', hasEntry: false });
    } else if (/^\*\s+\S.*$/.test(line) && logSections.length > 0) {
      logSections[logSections.length - 1]!.hasEntry = true;
    }
  }
  const dateHeadings = logSections.map((section) => section.date);
  const validDates = dateHeadings.every(isIsoDate);
  const newestFirst = dateHeadings.every(
    (date, index) => index === 0 || (dateHeadings[index - 1] ?? '') >= date
  );
  if (
    !/^#\s+\S.*$/m.test(document.body) ||
    dateHeadings.length === 0 ||
    !validDates ||
    !newestFirst ||
    !logSections.every((section) => section.hasEntry)
  ) {
    errors.push({
      code: 'okf.invalid_log_structure',
      message: 'OKF log.md must contain newest-first ISO date groups with list entries.',
    });
  }
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function isMachineReadableTimestamp(value: string): boolean {
  if (!ISO_8601_OFFSET_DATETIME_PATTERN.test(value)) return false;
  if (!isIsoDate(value.slice(0, 10))) return false;
  return !Number.isNaN(Date.parse(value));
}

function collectSecretLikeErrors(
  value: unknown,
  errors: KnowledgeValidationError[],
  ancestors: Set<object> = new Set()
): void {
  if (typeof value !== 'object' || value === null || ancestors.has(value)) return;
  ancestors.add(value);
  if (Array.isArray(value)) {
    value.forEach((entry) => {
      collectSecretLikeErrors(entry, errors, ancestors);
    });
  } else {
    for (const [field, entry] of Object.entries(value)) {
      if (SECRET_FIELD_PATTERN.test(field)) {
        errors.push({
          code: 'profile.secret_like_field',
          field: 'frontmatter',
          message: 'Knowledge pages must not carry secret-like fields.',
        });
      }
      collectSecretLikeErrors(entry, errors, ancestors);
    }
  }
  ancestors.delete(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasFrontmatterField(
  frontmatter: Record<string, OkfFrontmatterValue>,
  field: string
): boolean {
  return frontmatter[field] !== undefined;
}

function nonEmptyString(value: OkfFrontmatterValue | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function readStringList(
  fields: Record<string, OkfFrontmatterValue>,
  field: string,
  errors: KnowledgeValidationError[]
): readonly string[] {
  const value = fields[field];

  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) {
    return value;
  }

  errors.push({
    code: 'scope_schema.invalid_string_list',
    field,
    message: `Scope knowledge schema field ${field} must be a string array.`,
  });
  return [];
}

/** Attribution context for an edit whose `generated` metadata and `verified` guard Core owns. */
export interface NotebookEditAttribution {
  /** Actor whose edit changed this page; Core stamps `generated.by` and checks `verified`. */
  readonly actor: ActorRef;
  /** Timestamp stamped into `generated.at` (defaults to current ISO-8601 instant). */
  readonly at?: string;
  /** Exact previous page bytes before this edit, or null/undefined when the page is new. */
  readonly previousContent?: string | null;
}

function humanVerifiedSignatures(document: OkfDocument | null): string[] {
  const raw = document?.frontmatter.verified;
  if (raw === undefined || raw === null) return [];
  const entries = isPlainRecord(raw) ? [raw] : Array.isArray(raw) ? raw : [];
  const signatures: string[] = [];
  for (const entry of entries) {
    if (
      isPlainRecord(entry) &&
      typeof entry.by === 'string' &&
      entry.by.trim().toLowerCase().startsWith('human:')
    ) {
      signatures.push(canonicalJsonText(entry));
    }
  }
  return signatures;
}

/** Refuses any non-human edit that adds or modifies a `verified` entry naming a `human:` actor (A-KNW-6). */
function assertNoAgentHumanVerifiedChange(
  previousDoc: OkfDocument | null,
  nextDoc: OkfDocument,
  actor: ActorRef
): void {
  if (actor.kind === 'user') return;
  const available = new Map<string, number>();
  for (const signature of humanVerifiedSignatures(previousDoc)) {
    available.set(signature, (available.get(signature) ?? 0) + 1);
  }
  for (const signature of humanVerifiedSignatures(nextDoc)) {
    const remaining = available.get(signature) ?? 0;
    if (remaining <= 0) {
      throw new NotebookError('invalid_request', undefined, ['verified.human_actor_forbidden']);
    }
    available.set(signature, remaining - 1);
  }
}

function withoutCoreOwnedAttribution(document: OkfDocument): {
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
} {
  const frontmatter: Record<string, unknown> = { ...document.frontmatter };
  delete frontmatter[OKF_PROFILE_KEYS.reviewState];
  if (isPlainRecord(frontmatter.generated)) {
    const rest: Record<string, unknown> = { ...frontmatter.generated };
    delete rest.by;
    delete rest.at;
    if (Object.keys(rest).length === 0) {
      delete frontmatter.generated;
    } else {
      frontmatter.generated = rest;
    }
  } else {
    delete frontmatter.generated;
  }
  return { frontmatter, body: document.body };
}

/**
 * Normalizes service-owned publication-entry attribution before publication or retention of an
 * exact Review candidate (`x-openkit-review-state` means how this text enters the published
 * revision; it means nothing in an unpublished revision).
 *
 * When `edit` is supplied for a page-changing edit, Core also stamps `generated.by` and
 * `generated.at` (retaining other keys inside `generated`, allowing `generated` to be omitted by
 * the caller) and refuses non-human edits that add or alter a `human:` entry in `verified`.
 * Unchanged pages (including edits that differ only in Core-owned `generated.by`, `generated.at`,
 * or `x-openkit-review-state`) and non-edit callers (import, restore, reversal) keep the existing
 * page bytes untouched.
 */
export function attributedNotebookPageBytes(
  path: string,
  content: string,
  ownerScope: KnowledgeOwnerScope,
  reviewState: 'user-authored' | 'delegated' | 'accepted',
  edit?: NotebookEditAttribution
): string {
  return attributeNotebookPage(path, content, ownerScope, reviewState, edit).content;
}

/** Returns the parsed document only when it describes the exact bytes being kept. */
export function attributeNotebookPage(
  path: string,
  content: string,
  ownerScope: KnowledgeOwnerScope,
  reviewState: 'user-authored' | 'delegated' | 'accepted',
  edit?: NotebookEditAttribution
): { readonly content: string; readonly document?: OkfDocument } {
  const parsed = parseOkfDocument({ path, content });
  if (!parsed.ok)
    throw new NotebookError(
      'invalid_request',
      undefined,
      parsed.errors.map(({ code }) => code)
    );
  if (parsed.document.reserved) return { content, document: parsed.document };

  if (edit !== undefined) {
    if (
      edit.previousContent !== undefined &&
      edit.previousContent !== null &&
      content === edit.previousContent
    ) {
      return { content, document: parsed.document };
    }
    const previousParsed =
      edit.previousContent !== undefined && edit.previousContent !== null
        ? parseOkfDocument({ path, content: edit.previousContent })
        : null;
    if (
      edit.previousContent !== undefined &&
      edit.previousContent !== null &&
      previousParsed?.ok &&
      isDeepStrictEqual(
        withoutCoreOwnedAttribution(previousParsed.document),
        withoutCoreOwnedAttribution(parsed.document)
      )
    ) {
      return { content: edit.previousContent, document: previousParsed.document };
    }
    assertNoAgentHumanVerifiedChange(
      previousParsed?.ok ? previousParsed.document : null,
      parsed.document,
      edit.actor
    );
    const existingGenerated = isPlainRecord(parsed.document.frontmatter.generated)
      ? parsed.document.frontmatter.generated
      : {};
    const stamped = updateOkfFrontmatter({
      path,
      content,
      updates: {
        generated: {
          ...existingGenerated,
          by: generatedByForActor(edit.actor),
          at: edit.at ?? new Date().toISOString(),
        },
        [OKF_PROFILE_KEYS.reviewState]: reviewState,
      },
    });
    const stampedParsed = parseOkfDocument({ path, content: stamped });
    if (!stampedParsed.ok)
      throw new NotebookError(
        'invalid_request',
        undefined,
        stampedParsed.errors.map(({ code }) => code)
      );
    const profile = validateOpenKitKnowledgeProfile(stampedParsed.document, ownerScope);
    if (profile.conformance !== 'OpenKit-profile-valid')
      throw new NotebookError(
        'invalid_request',
        undefined,
        profile.errors.map(({ code }) => code)
      );
    return { content: stamped, document: stampedParsed.document };
  }

  const profile = validateOpenKitKnowledgeProfile(parsed.document, ownerScope);
  if (profile.conformance !== 'OpenKit-profile-valid')
    throw new NotebookError(
      'invalid_request',
      undefined,
      profile.errors.map(({ code }) => code)
    );
  if (parsed.document.frontmatter[OKF_PROFILE_KEYS.reviewState] === reviewState)
    return { content, document: parsed.document };
  return {
    content: updateOkfFrontmatter({
      path,
      content,
      updates: { [OKF_PROFILE_KEYS.reviewState]: reviewState },
    }),
  };
}
