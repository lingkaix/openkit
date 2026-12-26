import {
  isKnownVaultFieldType,
  resolveVaultFieldDeclaration,
  type VaultReferenceRecord,
  vaultReferenceFieldsOf,
  vaultReferenceWorkersMayHold,
} from '../storage/vault-native-codecs.js';

/*
 * Destination rules for Vault items and grants (`A-VLT-32`, `A-VLT-33`).
 *
 * - An item's `destinations_json` is either `null` ("not stated") or an array of canonical
 *   destinations (`[]` means "nowhere").
 * - A tool-server grant requires one exact HTTP(S) origin (`scheme://host[:port]`).
 * - A `core-connection` grant requires one canonical HTTP(S) origin or `host:port`.
 * - Paths where Core cannot check the destination (SSH signing, Kubernetes, Google, runtime-file,
 *   runtime-env, runtime-token) refuse any item that has a non-null destination list.
 */

const HOST_PORT_PATTERN = /^(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+):(\d{1,5})$/;

const PATHS_SUPPORTING_DESTINATION_LIST: ReadonlySet<string> = new Set([
  'gateway-only',
  'core-connection',
  'backend-provider',
  'provider',
  'git-https',
  'docker',
]);

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127) return true;
  }
  return false;
}

function normalizeHostPort(raw: string): string | null {
  const match = HOST_PORT_PATTERN.exec(raw);
  if (!match) return null;
  const host = match[1]!.toLowerCase();
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  // Use WHATWG URL parser with a synthetic scheme to reject malformed hostnames or IPv6 literals.
  try {
    const parsed = new URL(`https://${host}:${port}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    return `${parsed.hostname}:${port}`;
  } catch {
    return null;
  }
}

/**
 * Parses and normalizes an exact HTTP(S) origin (`scheme://host[:port]`).
 * Rejects credentials, non-empty paths, queries, fragments, and non-HTTP(S) schemes.
 */
export function normalizeExactOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || hasControlOrSpace(trimmed)) {
    throw new Error('Destination origin must be a valid HTTP(S) origin without whitespace.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (cause) {
    throw new Error(`Invalid destination origin "${trimmed}".`, { cause });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Destination origin must use http or https.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Destination origin must not contain credentials.');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Destination origin must not contain a query or fragment.');
  }
  if (parsed.pathname !== '/' || trimmed.endsWith('/')) {
    throw new Error('Destination origin must contain only scheme, host, and optional port.');
  }
  return parsed.origin;
}

/** Extracts the exact HTTP(S) origin from a full tool-server or provider endpoint URL. */
export function originOfEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed || hasControlOrSpace(trimmed)) {
    throw new Error('Endpoint must be a valid HTTP(S) URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (cause) {
    throw new Error(`Invalid endpoint URL "${trimmed}".`, { cause });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Endpoint URL must use http or https.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Endpoint URL must not contain embedded credentials.');
  }
  return parsed.origin;
}

/**
 * Normalizes a destination for a `core-connection` grant or an item's `destinations_json`:
 * accepts either an exact HTTP(S) origin (`https://discord.com`) or `host:port` (`smtp.example.org:465`).
 */
export function normalizeDestination(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || hasControlOrSpace(trimmed)) {
    throw new Error('Destination must be an HTTP(S) origin or host:port.');
  }
  if (trimmed.includes('://')) {
    return normalizeExactOrigin(trimmed);
  }
  const hostPort = normalizeHostPort(trimmed);
  if (!hostPort) {
    throw new Error(`Invalid destination "${trimmed}". Expected an HTTP(S) origin or host:port.`);
  }
  return hostPort;
}

/** Normalizes and deduplicates an item's destination list (`null` stays `null`; `[]` stays `[]`). */
export function normalizeItemDestinations(
  destinations: readonly string[] | null | undefined
): readonly string[] | null {
  if (destinations === undefined || destinations === null) return null;
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of destinations) {
    const canonical = normalizeDestination(entry);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      normalized.push(canonical);
    }
  }
  return normalized;
}

/**
 * Whether `next` is no wider than `previous` (narrowing allowed without replacing secret values).
 * - `null` -> anything (including `null` or any list) is narrowing/unchanged.
 * - list -> `null` is widening (refused).
 * - list -> list is narrowing iff every element of `next` is in `previous`.
 */
export function isDestinationListNarrowingOrEqual(
  previous: readonly string[] | null,
  next: readonly string[] | null
): boolean {
  if (previous === null) return true;
  if (next === null) return false;
  const allowed = new Set(previous.map(normalizeDestination));
  return next.every((entry) => allowed.has(normalizeDestination(entry)));
}

/**
 * Whether `next` strictly narrows `previous` (introduces a list where unrestricted, or drops at
 * least one destination without adding any).
 */
export function isDestinationListStrictlyNarrower(
  previous: readonly string[] | null,
  next: readonly string[] | null
): boolean {
  if (next === null) return false;
  if (previous === null) return true;
  const allowed = new Set(previous.map(normalizeDestination));
  const nextSet = new Set(next.map(normalizeDestination));
  if (nextSet.size >= allowed.size) return false;
  for (const entry of nextSet) {
    if (!allowed.has(entry)) return false;
  }
  return true;
}

/** Checks whether one concrete destination is allowed by an item's `destinations_json` list. */
export function isDestinationAllowedByItem(
  itemDestinations: readonly string[] | null,
  destination: string
): boolean {
  if (itemDestinations === null) return true;
  if (itemDestinations.length === 0) return false;
  const canonical = normalizeDestination(destination);
  return itemDestinations.some((allowed) => normalizeDestination(allowed) === canonical);
}

/**
 * Checks whether a Git-over-HTTPS or Docker credential-helper declared host is allowed by an
 * item's `destinations_json` list (`A-VLT-33`).
 */
export function isHelperHostAllowedByItem(
  itemDestinations: readonly string[] | null,
  declaredHost: string
): boolean {
  if (itemDestinations === null) return true;
  if (itemDestinations.length === 0) return false;
  const trimmed = declaredHost.trim().toLowerCase();
  if (!trimmed || hasControlOrSpace(trimmed)) return false;
  let parsedHelper: URL;
  try {
    if (trimmed.includes('://')) {
      parsedHelper = new URL(trimmed);
      if (parsedHelper.protocol !== 'https:') return false;
    } else {
      parsedHelper = new URL(`https://${trimmed}`);
    }
  } catch {
    return false;
  }
  if (parsedHelper.pathname !== '/' || parsedHelper.search || parsedHelper.hash) return false;
  const helperOrigin = parsedHelper.origin;
  const helperHost = parsedHelper.host;
  const helperHostname = parsedHelper.hostname;
  const helperPort = parsedHelper.port || '443';

  for (const entry of itemDestinations) {
    const canonical = normalizeDestination(entry);
    if (canonical.includes('://')) {
      const allowed = new URL(canonical);
      if (allowed.protocol === 'https:' && allowed.origin === helperOrigin) return true;
      if (allowed.host === helperHost && allowed.protocol === 'https:') return true;
    } else {
      const [allowedHost, allowedPort] = splitHostPort(canonical);
      if (allowedHost === helperHostname && allowedPort === helperPort) return true;
    }
  }
  return false;
}

function splitHostPort(canonicalHostPort: string): readonly [string, string] {
  const idx = canonicalHostPort.lastIndexOf(':');
  return [canonicalHostPort.slice(0, idx), canonicalHostPort.slice(idx + 1)];
}

/** Whether Core can enforce an item's non-null destination list on this delivery path (`A-VLT-33`). */
export function injectionPathSupportsItemDestinations(path: string): boolean {
  return PATHS_SUPPORTING_DESTINATION_LIST.has(path);
}

/** Typed refusal error raised when a grant request or creation violates item limits or `A-VLT-33`. */
export class VaultGrantLimitError extends Error {
  public readonly status: 400 | 409;
  public readonly code: string;

  public constructor(
    code: string,
    message: string,
    status: 400 | 409 = 400,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'VaultGrantLimitError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Validates field selection, exact tool-server destination (`A-VLT-33`), item destination list,
 * expiry, and `workers_may_hold` (`A-VLT-32`) before creating or issuing a Vault grant.
 */
export function validateGrantFieldAndDestination(input: {
  readonly reference: VaultReferenceRecord;
  readonly injectionPath: string;
  readonly field?: string | null | undefined;
  readonly destination?: string | null | undefined;
  readonly actionMcpEndpoint?: string | undefined;
  readonly connectorDigestVerified?: boolean | undefined;
  readonly resolvedConnectorEndpoint?: string | null | undefined;
  readonly missingDestinationHintEndpoint?: string | undefined;
  readonly missingDestinationStatus?: 400 | 409 | undefined;
  readonly nowMs?: number | undefined;
}): {
  readonly field: string | null;
  readonly destination: string | null;
} {
  const { reference, injectionPath } = input;
  const nowMs = input.nowMs ?? Date.now();
  if (reference.expiresAt != null) {
    const expMs = Date.parse(reference.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      throw new VaultGrantLimitError('vault_reference_not_active', 'Vault item has expired.', 409);
    }
  }
  let resolvedField: ReturnType<typeof resolveVaultFieldDeclaration>;
  try {
    resolvedField = resolveVaultFieldDeclaration(
      vaultReferenceFieldsOf(reference),
      input.field ?? null
    );
  } catch (cause) {
    throw new VaultGrantLimitError(
      'invalid_request',
      cause instanceof Error ? cause.message : 'Vault field selection is invalid.',
      400,
      { cause }
    );
  }
  if (!isKnownVaultFieldType(resolvedField.type)) {
    throw new VaultGrantLimitError(
      'invalid_request',
      `Vault field "${resolvedField.id}" has an unsupported field type and cannot be granted.`,
      400
    );
  }
  const effectiveField = input.field ?? null;
  const itemDestinations = reference.destinations ?? null;

  if (input.connectorDigestVerified) {
    if (input.destination != null) {
      throw new VaultGrantLimitError(
        'invalid_request',
        'A connector grant fixes its connection by digest and does not accept a separate destination.',
        400
      );
    }
    if (itemDestinations !== null) {
      if (!input.resolvedConnectorEndpoint) {
        throw new VaultGrantLimitError(
          'invalid_request',
          'Connector destination could not be verified against this Vault item’s allowed destinations.',
          400
        );
      }
      let connectorOrigin: string;
      try {
        connectorOrigin = originOfEndpoint(input.resolvedConnectorEndpoint);
      } catch (cause) {
        throw new VaultGrantLimitError(
          'invalid_request',
          'Connector endpoint origin is invalid.',
          400,
          { cause }
        );
      }
      if (!isDestinationAllowedByItem(itemDestinations, connectorOrigin)) {
        throw new VaultGrantLimitError(
          'invalid_request',
          'Connector destination is not in this Vault item’s allowed destinations.',
          400
        );
      }
    }
    return { field: effectiveField, destination: null };
  }

  if (input.actionMcpEndpoint) {
    let origin: string;
    try {
      origin = originOfEndpoint(input.actionMcpEndpoint);
    } catch (cause) {
      throw new VaultGrantLimitError(
        'invalid_request',
        cause instanceof Error ? cause.message : 'Action MCP endpoint is invalid.',
        400,
        { cause }
      );
    }
    if (input.destination != null) {
      let normalizedInput: string;
      try {
        normalizedInput = normalizeExactOrigin(input.destination);
      } catch (cause) {
        throw new VaultGrantLimitError(
          'invalid_request',
          cause instanceof Error ? cause.message : 'Grant destination is invalid.',
          400,
          { cause }
        );
      }
      if (normalizedInput !== origin) {
        throw new VaultGrantLimitError(
          'invalid_request',
          'Grant destination does not match the Action MCP endpoint origin.',
          400
        );
      }
    }
    if (itemDestinations !== null && !isDestinationAllowedByItem(itemDestinations, origin)) {
      throw new VaultGrantLimitError(
        'invalid_request',
        'Grant destination is not in this Vault item’s allowed destinations.',
        400
      );
    }
    return { field: effectiveField, destination: origin };
  }

  if (injectionPath === 'gateway-only') {
    if (!input.destination) {
      const hint = input.missingDestinationHintEndpoint
        ? ` Re-approve it for the current server endpoint (${input.missingDestinationHintEndpoint}).`
        : '';
      const status = input.missingDestinationStatus ?? 400;
      throw new VaultGrantLimitError(
        status === 409 ? 'vault_request_stale' : 'invalid_request',
        `Tool-server grants require one exact destination origin (scheme://host[:port]).${hint}`,
        status
      );
    }
    let origin: string;
    try {
      origin = normalizeExactOrigin(input.destination);
    } catch (cause) {
      throw new VaultGrantLimitError(
        'invalid_request',
        cause instanceof Error ? cause.message : 'Grant destination origin is invalid.',
        400,
        { cause }
      );
    }
    if (itemDestinations !== null && !isDestinationAllowedByItem(itemDestinations, origin)) {
      throw new VaultGrantLimitError(
        'invalid_request',
        'Grant destination is not in this Vault item’s allowed destinations.',
        400
      );
    }
    return { field: effectiveField, destination: origin };
  }

  if (input.destination != null) {
    throw new VaultGrantLimitError(
      'invalid_request',
      'Only tool-server grants accept a destination origin.',
      400
    );
  }
  if (
    (injectionPath === 'runtime-env' ||
      injectionPath === 'runtime-file' ||
      injectionPath === 'external-handle') &&
    itemDestinations !== null
  ) {
    throw new VaultGrantLimitError(
      'invalid_request',
      'Items with a destination list cannot be used on this delivery path; use an item without a destination list if you accept this.',
      400
    );
  }
  if (
    (injectionPath === 'runtime-env' || injectionPath === 'runtime-file') &&
    !vaultReferenceWorkersMayHold(reference)
  ) {
    throw new VaultGrantLimitError(
      'invalid_request',
      'This Vault item does not allow Workers to hold its value.',
      400
    );
  }
  return { field: effectiveField, destination: null };
}
