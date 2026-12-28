import {
  type ActorRef,
  AutomationIdSchema,
  RETAINED_FORMAT_VERSION,
  UserIdSchema,
} from '@openkit/protocol';
import { StorageOperationRefusalError } from './storage-operation-refusal.js';

/** Hard per-extension UTF-8 byte cap before decoding and on serialization (S3 §4.1). */
export const MAX_EXTENSION_BYTES = 16 * 1024;

/** Supported schema version for retained record extensions. */
export const EXTENSION_SCHEMA_VERSION = RETAINED_FORMAT_VERSION;

/** Closed authority classification governing unknown keys in retained records and extensions. */
export type RetainedAuthorityClass = 'authority' | 'descriptive';

/** Located warning emitted when authored descriptive input carries an unknown additive member. */
export interface RetainedExtensionWarning {
  readonly path: string;
  readonly key: string;
  readonly message: string;
}

/** Validated extension envelope decode result. */
export interface ValidatedExtensionsResult {
  readonly value: Readonly<Record<string, unknown>> | null;
  readonly warnings: readonly RetainedExtensionWarning[];
}

/** Options controlling retained extension admission. */
export interface ValidateExtensionsOptions {
  readonly authority: RetainedAuthorityClass;
  /** Optional narrower owner byte limit; effective cap is min(maxBytes, 16 KiB). */
  readonly maxBytes?: number | undefined;
  /** Registered known keys admitted inside this extension besides `schemaVersion`. */
  readonly knownKeys?: ReadonlySet<string> | undefined;
  /** Logical owner label for structured refusal diagnostics. */
  readonly owner?: string | undefined;
}

/** Closed relational principal columns replacing actor JSON blobs (S3 §4.1). */
export interface PrincipalColumns {
  readonly kind: ActorRef['kind'];
  readonly id: string;
  readonly responsibleUserId: string | null;
}

/** Closed relational owner-qualified object reference columns (S3 §4.1). */
export interface OwnedReferenceColumns {
  readonly ownerKind: 'server' | 'workspace' | 'user' | 'app' | 'nanohost' | 'server-knowledge';
  readonly ownerId: string;
  readonly objectId: string;
}

const FORBIDDEN_NESTED_EXTENSION_KEYS: ReadonlySet<string> = new Set([
  'requiredFeatures',
  'required_features',
  'extensions',
  'extensions_json',
]);

const VALID_ACTOR_KINDS: ReadonlySet<string> = new Set([
  'user',
  'agent',
  'automation',
  'integration',
  'system',
]);

const VALID_OWNER_KINDS: ReadonlySet<string> = new Set([
  'server',
  'workspace',
  'user',
  'app',
  'nanohost',
  'server-knowledge',
]);

function invalidFormat(check: string, detail?: string): never {
  throw new StorageOperationRefusalError('recovery_required', {
    check: detail ? `${check}:${detail}` : check,
    stage: 'validate',
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates that raw JSON text contains no duplicate keys in any object at any nesting depth.
 * Prevents shadowed restrictions or contradictory fields from passing `JSON.parse` silently.
 */
export function assertNoDuplicateJsonKeys(rawText: string): void {
  const len = rawText.length;
  let pos = 0;

  const skipWs = (): void => {
    while (pos < len) {
      const ch = rawText.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
  };

  const readString = (): string => {
    const start = pos;
    if (rawText.charCodeAt(pos) !== 0x22) invalidFormat('json-syntax');
    pos += 1;
    while (pos < len) {
      const ch = rawText.charCodeAt(pos);
      if (ch === 0x5c) {
        pos += 2;
        if (pos > len) invalidFormat('json-syntax');
        continue;
      }
      if (ch === 0x22) {
        pos += 1;
        return JSON.parse(rawText.slice(start, pos)) as string;
      }
      if (ch < 0x20) invalidFormat('json-syntax');
      pos += 1;
    }
    invalidFormat('json-syntax');
  };

  const scanValue = (): void => {
    skipWs();
    if (pos >= len) invalidFormat('json-syntax');
    const ch = rawText.charCodeAt(pos);
    if (ch === 0x7b) {
      // '{'
      pos += 1;
      skipWs();
      if (pos < len && rawText.charCodeAt(pos) === 0x7d) {
        pos += 1;
        return;
      }
      const seen = new Set<string>();
      for (;;) {
        skipWs();
        if (pos >= len || rawText.charCodeAt(pos) !== 0x22) invalidFormat('json-syntax');
        const key = readString();
        if (seen.has(key)) {
          invalidFormat('json-duplicate-key');
        }
        seen.add(key);
        skipWs();
        if (pos >= len || rawText.charCodeAt(pos) !== 0x3a) invalidFormat('json-syntax');
        pos += 1;
        scanValue();
        skipWs();
        if (pos >= len) invalidFormat('json-syntax');
        const sep = rawText.charCodeAt(pos);
        if (sep === 0x2c) {
          pos += 1;
          continue;
        }
        if (sep === 0x7d) {
          pos += 1;
          return;
        }
        invalidFormat('json-syntax');
      }
    }
    if (ch === 0x5b) {
      // '['
      pos += 1;
      skipWs();
      if (pos < len && rawText.charCodeAt(pos) === 0x5d) {
        pos += 1;
        return;
      }
      for (;;) {
        scanValue();
        skipWs();
        if (pos >= len) invalidFormat('json-syntax');
        const sep = rawText.charCodeAt(pos);
        if (sep === 0x2c) {
          pos += 1;
          continue;
        }
        if (sep === 0x5d) {
          pos += 1;
          return;
        }
        invalidFormat('json-syntax');
      }
    }
    if (ch === 0x22) {
      readString();
      return;
    }
    // primitive literal or number
    const start = pos;
    while (pos < len) {
      const c = rawText.charCodeAt(pos);
      if (
        c === 0x20 ||
        c === 0x09 ||
        c === 0x0a ||
        c === 0x0d ||
        c === 0x2c ||
        c === 0x5d ||
        c === 0x7d
      ) {
        break;
      }
      pos += 1;
    }
    if (pos === start) invalidFormat('json-syntax');
  };

  scanValue();
  skipWs();
  if (pos !== len) invalidFormat('json-syntax');
}

/**
 * Parses UTF-8 JSON text with pre-decode byte limit and duplicate-key rejection.
 */
export function parseStrictJsonText(rawText: string, maxBytes?: number): unknown {
  if (typeof rawText !== 'string') invalidFormat('json-type');
  if (maxBytes !== undefined && Buffer.byteLength(rawText, 'utf8') > maxBytes) {
    invalidFormat('json-size-limit');
  }
  assertNoDuplicateJsonKeys(rawText);
  try {
    return JSON.parse(rawText);
  } catch {
    invalidFormat('json-syntax');
  }
}

function assertNoForbiddenNestedExtensionMembers(
  value: unknown,
  path: string,
  warnings: RetainedExtensionWarning[],
  authority: RetainedAuthorityClass,
  knownTopLevelKeys: ReadonlySet<string> | undefined,
  isRoot: boolean
): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenNestedExtensionMembers(
        value[i],
        `${path}[${i}]`,
        warnings,
        authority,
        undefined,
        false
      );
    }
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (isRoot && key === 'schemaVersion') continue;
    if (FORBIDDEN_NESTED_EXTENSION_KEYS.has(key)) {
      invalidFormat('extension-forbidden-member');
    }
    const childPath = path ? `${path}.${key}` : key;
    if (isRoot) {
      const isKnown = knownTopLevelKeys?.has(key) ?? false;
      if (!isKnown) {
        if (authority === 'authority') {
          invalidFormat('extension-unknown-authority-key');
        }
        warnings.push({
          path: childPath,
          key,
          message: `Unknown descriptive extension key '${childPath}' preserved unused.`,
        });
      }
    }
    assertNoForbiddenNestedExtensionMembers(
      child,
      childPath,
      warnings,
      authority,
      undefined,
      false
    );
  }
}

/**
 * Validates and decodes an optional `extensions_json` SQL text column or document extension object.
 *
 * Enforces S3 §4.1:
 * - Absence (`null`/`undefined`) means none.
 * - UTF-8 size capped at `min(ownerLimit, 16 KiB)` before decoding.
 * - Rejects malformed JSON, duplicate keys, wrong types, unsupported `schemaVersion !== 1`,
 *   and nested `requiredFeatures` or `extensions` bags.
 * - Authority-bearing records fail closed on any unregistered key; descriptive records preserve
 *   unknown additive members (including nested ones) and emit located warnings.
 */
export function validateExtensionsJson(
  rawJson: string | null | undefined,
  options: ValidateExtensionsOptions
): ValidatedExtensionsResult {
  if (rawJson === null || rawJson === undefined) {
    return { value: null, warnings: [] };
  }
  const effectiveMaxBytes =
    options.maxBytes === undefined
      ? MAX_EXTENSION_BYTES
      : Math.min(options.maxBytes, MAX_EXTENSION_BYTES);
  const parsed = parseStrictJsonText(rawJson, effectiveMaxBytes);
  return validateExtensionsObject(parsed, options);
}

/** Validates an already-decoded extension object against S3 §4.1 rules. */
export function validateExtensionsObject(
  input: unknown,
  options: ValidateExtensionsOptions
): ValidatedExtensionsResult {
  if (input === null || input === undefined) {
    return { value: null, warnings: [] };
  }
  if (!isPlainObject(input)) {
    invalidFormat('extension-object');
  }
  if (!Object.hasOwn(input, 'schemaVersion') || input.schemaVersion !== EXTENSION_SCHEMA_VERSION) {
    invalidFormat('extension-version');
  }
  const warnings: RetainedExtensionWarning[] = [];
  assertNoForbiddenNestedExtensionMembers(
    input,
    'extensions',
    warnings,
    options.authority,
    options.knownKeys,
    true
  );
  return { value: input, warnings };
}

/**
 * Serializes an optional extension object for SQL `extensions_json`, validating both the structure
 * and the serialized UTF-8 byte length against `min(ownerLimit, 16 KiB)`.
 */
export function serializeExtensionsJson(
  input: Record<string, unknown> | null | undefined,
  options: ValidateExtensionsOptions
): string | null {
  if (input === null || input === undefined) return null;
  const validated = validateExtensionsObject(input, options);
  if (validated.value === null) return null;
  const encoded = JSON.stringify(validated.value);
  const effectiveMaxBytes =
    options.maxBytes === undefined
      ? MAX_EXTENSION_BYTES
      : Math.min(options.maxBytes, MAX_EXTENSION_BYTES);
  if (Buffer.byteLength(encoded, 'utf8') > effectiveMaxBytes) {
    invalidFormat('extension-size-limit');
  }
  return encoded;
}

/**
 * Merges a known-field edit onto a stored descriptive object without stripping unknown additive
 * members (including nested members) at their original locations (S3 §4.1, A-EVO-84).
 *
 * Explicit `undefined` values in `patch` leave the stored member untouched; explicit `null` or
 * scalar/array replacements update that known member. Plain-object values merge recursively.
 */
export function mergeDescriptiveRewrite<T extends Record<string, unknown>>(
  existing: Readonly<Record<string, unknown>>,
  patch: Partial<T>
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...existing };
  for (const [key, nextValue] of Object.entries(patch)) {
    if (nextValue === undefined) continue;
    const prevValue = existing[key];
    if (isPlainObject(prevValue) && isPlainObject(nextValue)) {
      result[key] = mergeDescriptiveRewrite(prevValue, nextValue);
    } else {
      result[key] = nextValue;
    }
  }
  return result;
}

/** Verifies the root aggregate `schema_version` column before decoding dependent rows. */
export function assertAggregateSchemaVersion(
  version: unknown,
  expected: number = RETAINED_FORMAT_VERSION
): number {
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version !== expected) {
    invalidFormat('schema-version');
  }
  return version;
}

/** Verifies a native integer SQL column within optional closed bounds. */
export function assertSafeSqlInteger(
  value: unknown,
  field: string,
  bounds?: { readonly min?: number; readonly max?: number }
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    invalidFormat('sql-integer', field);
  }
  if (bounds?.min !== undefined && value < bounds.min) {
    invalidFormat('sql-integer-min', field);
  }
  if (bounds?.max !== undefined && value > bounds.max) {
    invalidFormat('sql-integer-max', field);
  }
  return value;
}

/** Verifies a SQL boolean flag column (`0` or `1`). */
export function assertSqlFlag(value: unknown, field: string): 0 | 1 {
  if (value !== 0 && value !== 1) {
    invalidFormat('sql-flag', field);
  }
  return value;
}

/**
 * Accepts a lossless nanosecond timestamp via native `bigint` binding (or canonical decimal integer
 * string) and refuses lossy JavaScript `Number` values outside exact integer precision.
 */
export function assertLosslessNanoseconds(value: unknown, field: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) invalidFormat('nanoseconds-negative', field);
    return value;
  }
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
    return BigInt(value);
  }
  invalidFormat('nanoseconds-type', field);
}

/** Encodes a canonical `ActorRef` into closed relational `(kind, id, responsible_user_id)` columns. */
export function encodePrincipalColumns(actor: ActorRef): PrincipalColumns {
  if (actor.kind === 'user') {
    const id = UserIdSchema.parse(actor.id);
    return { kind: 'user', id, responsibleUserId: null };
  }
  if (actor.kind === 'automation') {
    const id = AutomationIdSchema.parse(actor.id);
    const responsibleUserId =
      actor.responsibleUserId === null ? null : UserIdSchema.parse(actor.responsibleUserId);
    return { kind: 'automation', id, responsibleUserId };
  }
  if (typeof actor.id !== 'string' || actor.id.length === 0) {
    invalidFormat('principal-id');
  }
  const responsibleUserId =
    actor.responsibleUserId === null ? null : UserIdSchema.parse(actor.responsibleUserId);
  return { kind: actor.kind, id: actor.id, responsibleUserId };
}

/** Decodes closed relational `(kind, id, responsible_user_id)` columns back to an `ActorRef`. */
export function decodePrincipalColumns(cols: {
  readonly kind: unknown;
  readonly id: unknown;
  readonly responsibleUserId: unknown;
}): ActorRef {
  if (typeof cols.kind !== 'string' || !VALID_ACTOR_KINDS.has(cols.kind)) {
    invalidFormat('principal-kind');
  }
  if (typeof cols.id !== 'string' || cols.id.length === 0) {
    invalidFormat('principal-id');
  }
  if (cols.kind === 'user') {
    if (cols.responsibleUserId !== null && cols.responsibleUserId !== undefined) {
      invalidFormat('principal-user-responsible');
    }
    return { kind: 'user', id: UserIdSchema.parse(cols.id) };
  }
  const responsibleUserId =
    cols.responsibleUserId === null
      ? null
      : typeof cols.responsibleUserId === 'string'
        ? UserIdSchema.parse(cols.responsibleUserId)
        : invalidFormat('principal-responsible');
  if (cols.kind === 'automation') {
    return {
      kind: 'automation',
      id: AutomationIdSchema.parse(cols.id),
      responsibleUserId,
    };
  }
  return {
    kind: cols.kind as 'agent' | 'integration' | 'system',
    id: cols.id,
    responsibleUserId,
  };
}

/** Validates an explicit `(owner_kind, owner_id, object_id)` cross-owner reference tuple. */
export function validateOwnedReferenceColumns(cols: {
  readonly ownerKind: unknown;
  readonly ownerId: unknown;
  readonly objectId: unknown;
}): OwnedReferenceColumns {
  if (typeof cols.ownerKind !== 'string' || !VALID_OWNER_KINDS.has(cols.ownerKind)) {
    invalidFormat('owned-ref-kind');
  }
  if (typeof cols.ownerId !== 'string' || cols.ownerId.length === 0) {
    invalidFormat('owned-ref-owner');
  }
  if (typeof cols.objectId !== 'string' || cols.objectId.length === 0) {
    invalidFormat('owned-ref-object');
  }
  return {
    ownerKind: cols.ownerKind as OwnedReferenceColumns['ownerKind'],
    ownerId: cols.ownerId,
    objectId: cols.objectId,
  };
}
