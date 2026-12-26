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
  } catch {
    throw new Error(`Invalid destination origin "${trimmed}".`);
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
  } catch {
    throw new Error(`Invalid endpoint URL "${trimmed}".`);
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
    parsedHelper = new URL(`https://${trimmed}`);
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
