import { CREDENTIAL_PATTERN } from '../knowledge/credential-patterns.mjs';

const REDACTED_VALUE = '[redacted]';
/** Names whose value is a secret or names an account, as the words of the name. */
const SECRET_NAMES =
  /_(?:authorization|auth|token|tokens|secret|secrets|password|passwords|passwd|pwd|passphrase|credential|credentials|cookie|cookies|apikey|account|account_id|codex_o_auth_account_slot_id|(?:api|access|private|signing|encryption|env)_keys?)_/;

/** Whether a name tells of a secret: `X-Api-Key`, `AWS_SECRET_ACCESS_KEY` and `accessToken`, but not `author` or `max_tokens`. */
function namesSecret(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toLowerCase();
  return (
    !/(?:^|_)(?:max|min|input|output|prompt|completion|total|cached|reasoning)_tokens$/.test(
      words
    ) && SECRET_NAMES.test(`_${words}_`)
  );
}

/**
 * Redacts a value for every reader of a Thread: each text, and the complete value under a name that
 * tells of a secret. A text that holds JSON is read as that JSON, because a tool server gives most of
 * its results in this form.
 *
 * @param value A value of JSON.
 * @returns The same shape. No rule can find every secret in free text.
 */
export function redactInternalAgentValue(value: unknown): unknown {
  if (typeof value === 'string') return redactShownText(value);
  if (Array.isArray(value)) return value.map(redactInternalAgentValue);
  if (!value || typeof value !== 'object') return value;
  // A list of settings names each one beside its value.
  const { name, key } = value as { readonly name?: unknown; readonly key?: unknown };
  const isSecretSetting = [name, key].some((one) => typeof one === 'string' && namesSecret(one));
  return Object.fromEntries(
    Object.entries(value).map(([member, held]) => [
      redactInternalAgentText(member),
      namesSecret(member) || (isSecretSetting && member === 'value')
        ? REDACTED_VALUE
        : redactInternalAgentValue(held),
    ])
  );
}

function redactShownText(text: string): string {
  const whole = redactJsonText(text);
  if (whole !== null) return whole;
  // A log can hold one JSON object in each line.
  const lines = text.split('\n').map((line) => redactJsonText(line) ?? line);
  return redactNamedValues(redactInternalAgentText(lines.join('\n'))).replace(
    new RegExp(CREDENTIAL_PATTERN),
    REDACTED_VALUE
  );
}

/** The redacted text of a JSON object, array or string. Null for every other text. */
function redactJsonText(text: string): string | null {
  if (!/^\s*[{["]/.test(text)) return null;
  let held: unknown;
  try {
    held = JSON.parse(text);
  } catch {
    return null;
  }
  const redacted = JSON.stringify(redactInternalAgentValue(held));
  return redacted === JSON.stringify(held) ? text : redacted;
}

/** Redacts what follows a secret name in plain text, as in `password: x`, `API_KEY=x` or `"token":"x"`. */
function redactNamedValues(text: string): string {
  const names = /(?<![\w.-])([A-Za-z_][\w.-]{0,100})\\*["']?\s{0,8}[:=]\s{0,8}/g;
  let shown = '';
  let from = 0;
  for (let found = names.exec(text); found; found = names.exec(text)) {
    const name = found[1] as string;
    if (!namesSecret(name)) continue;
    // A header has several words. Every other value ends with its quote or with the first word.
    const value = /authorization|cookie/i.test(name)
      ? /[^\r\n]*/y
      : /"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;}]*/y;
    value.lastIndex = names.lastIndex;
    const held = value.exec(text)?.[0] ?? '';
    const quote = /^(["']).*\1$/s.exec(held)?.[1] ?? '';
    const end = names.lastIndex + held.length;
    shown += `${text.slice(from, names.lastIndex)}${quote}${REDACTED_VALUE}${quote}`;
    from = end;
    names.lastIndex = end;
  }
  return shown + text.slice(from);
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
