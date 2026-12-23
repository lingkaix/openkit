const REDACTED_VALUE = '[redacted]';
/** Names of members whose value is a secret or can name an account. */
const SENSITIVE_KEY_PATTERN =
  /prompt|token|authorization|auth|api[-_]?key|envKey|secret|password|account|codexOAuthAccountSlotId/i;

/**
 * Redacts every text in a value, and the complete value of a member whose name tells of a secret.
 *
 * @param value A value of JSON.
 * @returns The same shape, safe to show to every reader of a Thread.
 */
export function redactInternalAgentValue(value: unknown): unknown {
  if (typeof value === 'string') return redactInternalAgentText(value);
  if (Array.isArray(value)) return value.map(redactInternalAgentValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, member]) => [
      key,
      SENSITIVE_KEY_PATTERN.test(key) ? REDACTED_VALUE : redactInternalAgentValue(member),
    ])
  );
}

/**
 * Redacts sensitive substrings while preserving complete JSON values and opaque text.
 *
 * @param value Diagnostics or model-visible text.
 * @returns Text with common secret, token, authorization, and account-id patterns removed.
 */
export function redactInternalAgentText(value: string): string {
  // JSON.parse of text that cannot be JSON throws; capture asks this of every request string.
  if (!canBeJson(value)) return redactOpaqueText(value);
  try {
    JSON.parse(value);
  } catch (error) {
    if (error instanceof SyntaxError) return redactOpaqueText(value);
    throw error;
  }
  // Decode string tokens, including property names, without rebuilding JSON or changing other bytes.
  // Capture and evidence readers detect redaction by byte inequality; safe JSON stays byte-identical.
  return value.replace(/"(?:\\.|[^"\\])*"/g, (literal) => {
    const decoded = JSON.parse(literal) as string;
    const redacted = redactInternalAgentText(decoded);
    return redacted === decoded ? literal : JSON.stringify(redacted);
  });
}

/** JSON values start with `{`, `[`, `"`, a number, `-`, `true`, `false` or `null`. */
function canBeJson(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue;
    return (
      code === 0x7b ||
      code === 0x5b ||
      code === 0x22 ||
      code === 0x2d ||
      (code >= 0x30 && code <= 0x39) ||
      code === 0x74 ||
      code === 0x66 ||
      code === 0x6e
    );
  }
  return false;
}

/** Applies the existing common credential filters to one non-JSON text value. */
function redactOpaqueText(value: string): string {
  return value
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi, `$1${REDACTED_VALUE}`)
    .replace(/\bbearer\s+[a-z0-9._~+/-]+=*/gi, `Bearer ${REDACTED_VALUE}`)
    .replace(
      /\b(token|secret|account[_-]?id|api[_-]?key)\s*[:=]\s*["']?[^,\s"'}]+/gi,
      `$1=${REDACTED_VALUE}`
    )
    .replace(/\b(?:sk-[a-z0-9_-]+|hf_[a-z0-9_-]+|ghp_[a-z0-9_-]+)\b/gi, REDACTED_VALUE);
}
