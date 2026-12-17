const REDACTED_VALUE = '[redacted]';
const SENSITIVE_KEY_PATTERN =
  /prompt|token|authorization|auth|api[-_]?key|envKey|secret|password|account|codexOAuthAccountSlotId/i;

/**
 * Redacts a diagnostics value recursively.
 *
 * @param value Arbitrary diagnostics value.
 * @returns Redacted diagnostics value safe for app diagnostics and internal agent tools.
 */
export function redactInternalAgentDiagnosticValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => redactInternalAgentDiagnosticValue(entry));
  }
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};

    for (const [key, nested] of Object.entries(value)) {
      output[key] = SENSITIVE_KEY_PATTERN.test(key)
        ? REDACTED_VALUE
        : redactInternalAgentDiagnosticValue(nested);
    }

    return output;
  }
  if (typeof value === 'string') {
    return redactInternalAgentText(value);
  }

  return value;
}

/**
 * Redacts sensitive substrings while preserving complete JSON values and opaque text.
 *
 * @param value Diagnostics or model-visible text.
 * @returns Text with common secret, token, authorization, and account-id patterns removed.
 */
export function redactInternalAgentText(value: string): string {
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

/** One operator-log link. Class and code stay; the message has already been redacted. */
export type RedactedCauseLink = {
  readonly class: string;
  readonly code: string | null;
  readonly message: string;
};

const CAUSE_CHAIN_DEPTH = 8;
const CAUSE_MESSAGE_LIMIT = 500;

/**
 * Redacts one cause message. Decoder and snapshot text keep the same fixed sentences as the public publisher, matched by class name so this module stays free of that publisher.
 *
 * @param error Cause value at this level.
 * @param className Error name or primitive kind.
 * @param message Authored message before redaction.
 * @returns Bounded text safe for the operator log.
 */
function redactedCauseMessage(error: unknown, className: string, message: string): string {
  if (error instanceof SyntaxError || className === 'ZodError') {
    return 'The record could not be processed.';
  }
  if (className === 'AgentEnvironmentSnapshotPreparationError') {
    return 'The agent environment snapshot could not be prepared.';
  }
  if (className === 'AgentEnvironmentSnapshotReadError') {
    return 'The retained record could not be read.';
  }
  try {
    const redacted = redactInternalAgentText(message);
    return redacted.length > CAUSE_MESSAGE_LIMIT
      ? redacted.slice(0, CAUSE_MESSAGE_LIMIT)
      : redacted;
  } catch {
    return 'The record could not be processed.';
  }
}

function causeClassName(error: object): string {
  const name = (error as { name?: unknown }).name;
  if (typeof name === 'string' && name.length > 0) return name;
  const ctor = error.constructor?.name;
  return typeof ctor === 'string' && ctor.length > 0 && ctor !== 'Object' ? ctor : 'Error';
}

function causeCode(error: object): string | null {
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function appendCauseLink(
  error: unknown,
  links: RedactedCauseLink[],
  seen: Set<object>,
  depth: number
): void {
  if (depth >= CAUSE_CHAIN_DEPTH || links.length >= CAUSE_CHAIN_DEPTH) return;
  if (typeof error === 'string') {
    links.push({
      class: 'string',
      code: null,
      message: redactedCauseMessage(error, 'string', error),
    });
    return;
  }
  if (typeof error !== 'object' || error === null) {
    if (error === undefined || error === null) return;
    const rendered = String(error);
    links.push({
      class: typeof error,
      code: null,
      message: redactedCauseMessage(error, typeof error, rendered),
    });
    return;
  }
  if (seen.has(error)) return;
  seen.add(error);
  const className = causeClassName(error);
  const authored =
    typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : '';
  links.push({
    class: className,
    code: causeCode(error),
    message: redactedCauseMessage(error, className, authored),
  });
  const nextDepth = depth + 1;
  if (nextDepth >= CAUSE_CHAIN_DEPTH) return;
  const nested = (error as { errors?: unknown }).errors;
  if (Array.isArray(nested)) {
    for (const entry of nested) {
      appendCauseLink(entry, links, seen, nextDepth);
      if (links.length >= CAUSE_CHAIN_DEPTH) return;
    }
  }
  if ('cause' in error)
    appendCauseLink((error as { cause?: unknown }).cause, links, seen, nextDepth);
}

/**
 * Walks a standard cause chain and AggregateError entries to a fixed depth.
 *
 * @param error Caught failure, including a string cause.
 * @returns Class, code, and redacted message for each level. Stacks are omitted.
 */
export function redactedErrorCauseChain(error: unknown): readonly RedactedCauseLink[] {
  const links: RedactedCauseLink[] = [];
  appendCauseLink(error, links, new Set(), 0);
  return links;
}

/**
 * Writes one operator record for a replaced error. String fields and the cause chain use the existing redaction. A sink failure stays inside the caller.
 *
 * @param event Stable event name.
 * @param error Caught failure whose chain is redacted.
 * @param fields Caller-supplied ids and stages. Sensitive keys and string values are redacted.
 */
export function logRedactedErrorCause(
  event: string,
  error: unknown,
  fields?: Record<string, string | number | boolean | null>
): void {
  const safeFields: Record<string, string | number | boolean | null> = {};
  if (fields) {
    for (const [key, value] of Object.entries(fields)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        safeFields[key] = REDACTED_VALUE;
        continue;
      }
      safeFields[key] =
        typeof value === 'string' ? redactedCauseMessage(value, 'string', value) : value;
    }
  }
  console.error(event, { ...safeFields, causes: redactedErrorCauseChain(error) });
}
