const REDACTED_VALUE = '[redacted]';
const SENSITIVE_KEY_PATTERN =
  /prompt|token|authorization|auth|api[-_]?key|envKey|secret|password|account|cookie|codexOAuthAccountSlotId/i;
const ASSIGNMENT_KEY =
  'codexOAuthAccountSlotId|refresh[-_]?token|access[-_]?token|api[-_]?key|authorization|password|account[-_]?id|envKey|secret|prompt|cookie|token|auth';
const SAFE_CLASS_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,80}$/;
const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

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
  try {
    return redactJsonText(value);
  } catch (error) {
    if (error instanceof SyntaxError) return redactOpaqueText(value);
    throw error;
  }
}

/** Applies credential filters to one non-JSON text value. Secrets are removed before any later length cap. */
function redactOpaqueText(value: string): string {
  const assignment = new RegExp(
    `\\b(${ASSIGNMENT_KEY})\\s*[:=]\\s*(?!bearer\\b)["']?[^,\\s"'}]+`,
    'gi'
  );
  const query = new RegExp(`([?&](?:${ASSIGNMENT_KEY})\\s*=\\s*)[^&#\\s]*`, 'gi');
  return redactHighEntropy(
    value
      .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, `$1${REDACTED_VALUE}@`)
      .replace(query, `$1${REDACTED_VALUE}`)
      .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi, `$1${REDACTED_VALUE}`)
      .replace(/\bbearer\s+[a-z0-9._~+/-]+=*/gi, `Bearer ${REDACTED_VALUE}`)
      .replace(/\bbasic\s+[a-z0-9+/=_-]{8,}/gi, `Basic ${REDACTED_VALUE}`)
      .replace(assignment, `$1=${REDACTED_VALUE}`)
      .replace(
        /\b(?:sk-[a-z0-9_-]+|hf_[a-z0-9_-]+|ghp_[a-z0-9_-]+|okt_[a-z0-9_-]+)\b/gi,
        REDACTED_VALUE
      )
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED_VALUE)
  );
}

/** Masks a long unmarked token whose alphabet is denser than hex. */
function redactHighEntropy(value: string): string {
  return value.replace(/[A-Za-z0-9+/_=-]{32,}/g, (token) => {
    if (/^[0-9a-f]+$/i.test(token)) return token;
    const freq = new Map<string, number>();
    for (const char of token) freq.set(char, (freq.get(char) ?? 0) + 1);
    let entropy = 0;
    for (const count of freq.values()) {
      const p = count / token.length;
      entropy -= p * Math.log2(p);
    }
    return entropy > 3.5 ? REDACTED_VALUE : token;
  });
}

/**
 * Walks JSON text so sensitive keys lose their values and safe bytes stay identical.
 * A scanner failure falls back to per-string redaction rather than publishing the raw text.
 */
function redactJsonText(text: string): string {
  let index = 0;
  let out = '';
  const copyWs = () => {
    while (index < text.length && /\s/.test(text[index] ?? '')) {
      out += text[index];
      index += 1;
    }
  };
  const skipWs = () => {
    while (index < text.length && /\s/.test(text[index] ?? '')) index += 1;
  };
  const takeString = (): string => {
    const start = index;
    if (text[index] !== '"') throw new SyntaxError('JSON string expected.');
    index += 1;
    while (index < text.length) {
      if (text[index] === '\\') {
        index += 2;
        continue;
      }
      if (text[index] === '"') {
        index += 1;
        return text.slice(start, index);
      }
      index += 1;
    }
    throw new SyntaxError('Unterminated JSON string.');
  };
  const emitRaw = (pattern: RegExp) => {
    const match = pattern.exec(text.slice(index));
    if (!match) throw new SyntaxError('JSON literal expected.');
    out += match[0];
    index += match[0].length;
  };
  const skipRaw = (pattern: RegExp) => {
    const match = pattern.exec(text.slice(index));
    if (!match) throw new SyntaxError('JSON literal expected.');
    index += match[0].length;
  };
  const numberPattern = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/;
  const word = (literal: string): boolean =>
    text.startsWith(literal, index) && !/[A-Za-z0-9_]/.test(text[index + literal.length] ?? '');
  function skipValue(): void {
    skipWs();
    if (text[index] === '"') {
      takeString();
      return;
    }
    if (text[index] === '{') {
      skipObject();
      return;
    }
    if (text[index] === '[') {
      skipArray();
      return;
    }
    if (word('true') || word('false') || word('null')) {
      index += text.startsWith('true', index) ? 4 : text.startsWith('false', index) ? 5 : 4;
      return;
    }
    skipRaw(numberPattern);
  }
  function skipObject(): void {
    index += 1;
    skipWs();
    if (text[index] === '}') {
      index += 1;
      return;
    }
    while (index < text.length) {
      skipWs();
      takeString();
      skipWs();
      if (text[index] !== ':') throw new SyntaxError('JSON colon expected.');
      index += 1;
      skipValue();
      skipWs();
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === '}') {
        index += 1;
        return;
      }
      throw new SyntaxError('JSON object expected.');
    }
    throw new SyntaxError('Unterminated JSON object.');
  }
  function skipArray(): void {
    index += 1;
    skipWs();
    if (text[index] === ']') {
      index += 1;
      return;
    }
    while (index < text.length) {
      skipValue();
      skipWs();
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === ']') {
        index += 1;
        return;
      }
      throw new SyntaxError('JSON array expected.');
    }
    throw new SyntaxError('Unterminated JSON array.');
  }
  function emitValue(mask: boolean): void {
    copyWs();
    if (mask) {
      skipValue();
      out += JSON.stringify(REDACTED_VALUE);
      return;
    }
    if (text[index] === '"') {
      const literal = takeString();
      const decoded = JSON.parse(literal) as string;
      const redacted = redactInternalAgentText(decoded);
      out += redacted === decoded ? literal : JSON.stringify(redacted);
      return;
    }
    if (text[index] === '{') {
      emitObject();
      return;
    }
    if (text[index] === '[') {
      emitArray();
      return;
    }
    if (word('true') || word('false') || word('null')) {
      const literal = text.startsWith('true', index)
        ? 'true'
        : text.startsWith('false', index)
          ? 'false'
          : 'null';
      out += literal;
      index += literal.length;
      return;
    }
    emitRaw(numberPattern);
  }
  function emitObject(): void {
    out += text[index];
    index += 1;
    copyWs();
    if (text[index] === '}') {
      out += text[index];
      index += 1;
      return;
    }
    while (index < text.length) {
      copyWs();
      const literal = takeString();
      const decoded = JSON.parse(literal) as string;
      const redacted = redactInternalAgentText(decoded);
      out += redacted === decoded ? literal : JSON.stringify(redacted);
      copyWs();
      if (text[index] !== ':') throw new SyntaxError('JSON colon expected.');
      out += text[index];
      index += 1;
      // A key that already carried a credential is rewritten above. Its value stays.
      emitValue(redacted === decoded && SENSITIVE_KEY_PATTERN.test(decoded));
      copyWs();
      if (text[index] === ',') {
        out += text[index];
        index += 1;
        continue;
      }
      if (text[index] === '}') {
        out += text[index];
        index += 1;
        return;
      }
      throw new SyntaxError('JSON object expected.');
    }
    throw new SyntaxError('Unterminated JSON object.');
  }
  function emitArray(): void {
    out += text[index];
    index += 1;
    copyWs();
    if (text[index] === ']') {
      out += text[index];
      index += 1;
      return;
    }
    while (index < text.length) {
      emitValue(false);
      copyWs();
      if (text[index] === ',') {
        out += text[index];
        index += 1;
        continue;
      }
      if (text[index] === ']') {
        out += text[index];
        index += 1;
        return;
      }
      throw new SyntaxError('JSON array expected.');
    }
    throw new SyntaxError('Unterminated JSON array.');
  }
  emitValue(false);
  copyWs();
  if (index !== text.length) throw new SyntaxError('Trailing JSON text.');
  return out;
}

/** One operator-log link. Class and code stay only when they are short identifiers. */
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

function safeClassName(value: string): string {
  return SAFE_CLASS_NAME.test(value) ? value : REDACTED_VALUE;
}

function safeCode(value: string): string {
  return SAFE_CODE.test(value) ? value : REDACTED_VALUE;
}

function causeClassName(error: object): string {
  const name = (error as { name?: unknown }).name;
  if (typeof name === 'string' && name.length > 0) return safeClassName(name);
  const ctor = error.constructor?.name;
  return typeof ctor === 'string' && ctor.length > 0 && ctor !== 'Object'
    ? safeClassName(ctor)
    : 'Error';
}

function causeCode(error: object): string | null {
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? safeCode(code) : null;
}

function appendCauseLink(
  error: unknown,
  links: RedactedCauseLink[],
  seen: Set<object>,
  depth: number,
  budget: { n: number }
): void {
  if (
    budget.n >= CAUSE_CHAIN_DEPTH ||
    links.length >= CAUSE_CHAIN_DEPTH ||
    depth >= CAUSE_CHAIN_DEPTH
  )
    return;
  budget.n += 1;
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
      class: safeClassName(typeof error),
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
      if (budget.n >= CAUSE_CHAIN_DEPTH || links.length >= CAUSE_CHAIN_DEPTH) return;
      appendCauseLink(entry, links, seen, nextDepth, budget);
    }
  }
  if (budget.n >= CAUSE_CHAIN_DEPTH || links.length >= CAUSE_CHAIN_DEPTH) return;
  if ('cause' in error)
    appendCauseLink((error as { cause?: unknown }).cause, links, seen, nextDepth, budget);
}

/**
 * Walks a standard cause chain and AggregateError entries to a fixed depth.
 *
 * @param error Caught failure, including a string cause.
 * @returns Class, code, and redacted message for each level. Stacks are omitted.
 */
export function redactedErrorCauseChain(error: unknown): readonly RedactedCauseLink[] {
  const links: RedactedCauseLink[] = [];
  appendCauseLink(error, links, new Set(), 0, { n: 0 });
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
