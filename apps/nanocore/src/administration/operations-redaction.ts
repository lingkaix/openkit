import { redactInternalAgentValue } from '../internal-agents/redaction.js';
import { CREDENTIAL_PATTERN } from '../knowledge/credential-patterns.mjs';

const CREDENTIAL_SCRUB = new RegExp(CREDENTIAL_PATTERN);

const HOST_URI_PATH_PATTERN = /\b(?:file|unix):\/\/[^\s"'`<>()[\]{},;]+/gi;
const WINDOWS_DRIVE_PATH_PATTERN = /(?<![A-Za-z0-9_])[A-Za-z]:\\[^\s"'`<>()[\]{},;]+/g;
const WINDOWS_UNC_PATH_PATTERN = /\\\\[A-Za-z0-9._-]+\\[^\s"'`<>()[\]{},;]+/g;
const UNIX_HOST_PATH_PATTERN =
  /(?<![A-Za-z0-9._~:/-])\/(?:home|Users|root|var|etc|mnt|srv|opt|tmp|run|proc|sys|dev|data|private|volumes|Volumes|media|host)(?:\/[^\s"'`<>()[\]{},;]*)+/g;
const PRIVATE_HOST_ADDRESS_PATTERN =
  /\b(?:(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3})(?::\d{1,5})?|localhost:\d{1,5})\b/gi;

function scrubText(text: string): string {
  return text
    .replace(CREDENTIAL_SCRUB, '[redacted]')
    .replace(HOST_URI_PATH_PATTERN, '[redacted-host-path]')
    .replace(WINDOWS_DRIVE_PATH_PATTERN, '[redacted-host-path]')
    .replace(WINDOWS_UNC_PATH_PATTERN, '[redacted-host-path]')
    .replace(UNIX_HOST_PATH_PATTERN, '[redacted-host-path]')
    .replace(PRIVATE_HOST_ADDRESS_PATTERN, '[redacted-host-address]');
}

function scrubRecursive(value: unknown): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubRecursive);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = scrubRecursive(entry);
    }
    return out;
  }
  return value;
}

/**
 * Redacts credentials, secret-named keys, private Host mount/filesystem paths, and private Host
 * network addresses from any operations-agent tool output or finding value before storage or model
 * consumption.
 */
export function redactOperationsValue(value: unknown): unknown {
  return scrubRecursive(redactInternalAgentValue(value));
}

/**
 * Redacts credentials and private Host paths/addresses from operations-agent text, recommendations,
 * and Server Knowledge finding submissions.
 */
export function redactOperationsText(value: string): string {
  const redacted = redactOperationsValue(value);
  return typeof redacted === 'string' ? redacted : scrubText(String(redacted));
}
