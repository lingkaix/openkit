#!/usr/bin/env node
/**
 * A production catch under apps/nanocore/src that replaces an error with a fixed
 * sentence must bind that error and pass it as a standard cause, or log it through
 * logRedactedErrorCause when the replacement is a response or record.
 * Biome useErrorCause only sees `new Error`, so this check covers the other classes.
 * Object.assign makes `cause` enumerable, so a cause key there fails this check.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'nanocore', 'src');

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === 'test-support') continue;
      walk(path, out);
      continue;
    }
    if (!name.endsWith('.ts') || name.endsWith('.test.ts') || name.endsWith('.spec.ts')) continue;
    out.push(path);
  }
  return out;
}

function skipString(text, i) {
  const quote = text[i];
  let k = i + 1;
  while (k < text.length) {
    if (text[k] === '\\') {
      k += 2;
      continue;
    }
    if (quote === '`' && text[k] === '$' && text[k + 1] === '{') {
      k = matchCloser(text, k + 1, '{', '}');
      continue;
    }
    if (text[k] === quote) return k + 1;
    k += 1;
  }
  return text.length;
}

function matchCloser(text, i, open, close) {
  let depth = 0;
  let k = i;
  while (k < text.length) {
    const c = text[k];
    if (c === "'" || c === '"' || c === '`') {
      k = skipString(text, k);
      continue;
    }
    if (text.startsWith('//', k)) {
      const nl = text.indexOf('\n', k);
      k = nl < 0 ? text.length : nl;
      continue;
    }
    if (text.startsWith('/*', k)) {
      const end = text.indexOf('*/', k + 2);
      k = end < 0 ? text.length : end + 1;
      continue;
    }
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return k + 1;
    } else if (c === '(' || c === '[' || c === '{') {
      const pair = { '(': ')', '[': ']', '{': '}' };
      k = matchCloser(text, k, c, pair[c]);
      continue;
    }
    k += 1;
  }
  return text.length;
}

function isWord(text, i, word) {
  if (!text.startsWith(word, i)) return false;
  const before = i > 0 ? text[i - 1] : '';
  const after = text[i + word.length] ?? '';
  return !/[A-Za-z0-9_$]/.test(before) && !/[A-Za-z0-9_$]/.test(after);
}

function skipTrivia(text, i) {
  let k = i;
  while (k < text.length) {
    if (/\s/.test(text[k])) {
      k += 1;
      continue;
    }
    if (text.startsWith('//', k)) {
      const nl = text.indexOf('\n', k);
      k = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (text.startsWith('/*', k)) {
      const end = text.indexOf('*/', k + 2);
      k = end < 0 ? text.length : end + 2;
      continue;
    }
    break;
  }
  return k;
}

function catches(text) {
  const found = [];
  let i = 0;
  while (i < text.length) {
    const at = text.indexOf('catch', i);
    if (at < 0) break;
    if (!isWord(text, at, 'catch')) {
      i = at + 5;
      continue;
    }
    let prev = at - 1;
    while (prev >= 0 && /\s/.test(text[prev])) prev -= 1;
    if (prev < 0 || text[prev] !== '}') {
      i = at + 5;
      continue;
    }
    let j = skipTrivia(text, at + 5);
    let binding = null;
    if (text[j] === '(') {
      const end = matchCloser(text, j, '(', ')');
      binding = text.slice(j + 1, end - 1).trim() || null;
      j = skipTrivia(text, end);
    }
    if (text[j] !== '{') {
      i = at + 5;
      continue;
    }
    const end = matchCloser(text, j, '{', '}');
    const line = text.slice(0, at).split('\n').length;
    found.push({ line, binding, body: text.slice(j + 1, end - 1), bodyStart: j + 1 });
    // Keep scanning inside the body so a nested catch is its own replacement path.
    i = j + 1;
  }
  return found;
}

function bindingName(binding) {
  if (!binding) return null;
  const name = binding.split(':')[0].trim();
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : null;
}

function skipNestedCatch(text, i) {
  let j = skipTrivia(text, i + 5);
  if (text[j] === '(') j = skipTrivia(text, matchCloser(text, j, '(', ')'));
  if (text[j] === '{') return matchCloser(text, j, '{', '}');
  return i + 5;
}

function skipFunction(text, i) {
  let k = i + 'function'.length;
  k = skipTrivia(text, k);
  if (text[k] === '*') k = skipTrivia(text, k + 1);
  if (/[A-Za-z_$]/.test(text[k] ?? '')) {
    while (k < text.length && /[A-Za-z0-9_$]/.test(text[k])) k += 1;
    k = skipTrivia(text, k);
  }
  if (text[k] === '(') k = skipTrivia(text, matchCloser(text, k, '(', ')'));
  if (text[k] === '{') return matchCloser(text, k, '{', '}');
  return i + 'function'.length;
}

function skipArrow(text, i) {
  const k = skipTrivia(text, i + 2);
  if (text[k] === '{') return matchCloser(text, k, '{', '}');
  return i + 2;
}

/** Throw and return statements in this catch, excluding nested functions and nested catches. */
function replacementStatements(body) {
  const statements = [];
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === "'" || c === '"' || c === '`') {
      i = skipString(body, i);
      continue;
    }
    if (body.startsWith('//', i)) {
      const nl = body.indexOf('\n', i);
      i = nl < 0 ? body.length : nl + 1;
      continue;
    }
    if (body.startsWith('/*', i)) {
      const end = body.indexOf('*/', i + 2);
      i = end < 0 ? body.length : end + 2;
      continue;
    }
    if (isWord(body, i, 'function')) {
      i = skipFunction(body, i);
      continue;
    }
    if (body.startsWith('=>', i)) {
      i = skipArrow(body, i);
      continue;
    }
    if (isWord(body, i, 'catch')) {
      let prev = i - 1;
      while (prev >= 0 && /\s/.test(body[prev])) prev -= 1;
      if (prev >= 0 && body[prev] === '}') {
        i = skipNestedCatch(body, i);
        continue;
      }
    }
    if (isWord(body, i, 'throw') || isWord(body, i, 'return')) {
      const start = i;
      let paren = 0;
      let brace = 0;
      let bracket = 0;
      let k = i;
      while (k < body.length) {
        const ch = body[k];
        if (ch === "'" || ch === '"' || ch === '`') {
          k = skipString(body, k);
          continue;
        }
        if (body.startsWith('//', k)) {
          const nl = body.indexOf('\n', k);
          k = nl < 0 ? body.length : nl;
          continue;
        }
        if (body.startsWith('/*', k)) {
          const end = body.indexOf('*/', k + 2);
          k = end < 0 ? body.length : end + 1;
          continue;
        }
        if (ch === '(') paren += 1;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') bracket += 1;
        else if (ch === ']') bracket = Math.max(0, bracket - 1);
        else if (ch === '{') brace += 1;
        else if (ch === '}') {
          if (brace === 0 && paren === 0 && bracket === 0) break;
          brace -= 1;
        } else if (ch === ';' && paren === 0 && brace === 0 && bracket === 0) {
          k += 1;
          break;
        }
        k += 1;
      }
      statements.push(body.slice(start, k));
      i = k;
      continue;
    }
    i += 1;
  }
  return statements;
}

function fixedSentences(statement) {
  const sentences = [];
  let i = 0;
  while (i < statement.length) {
    const c = statement[i];
    if (c !== "'" && c !== '"' && c !== '`') {
      i += 1;
      continue;
    }
    const end = skipString(statement, i);
    const raw = statement.slice(i + 1, end - 1);
    const parts = c === '`' ? raw.split(/\$\{[\s\S]*\}/) : [raw];
    for (const part of parts) {
      if (!part.includes(' ')) continue;
      if (part.startsWith('http') || part.startsWith('./') || part.includes('SELECT ')) continue;
      if (part.includes('=>')) continue;
      const pre = statement.slice(Math.max(0, i - 40), i);
      if (/(?:===|!==|==|!=)\s*$/.test(pre) || /includes\(\s*$/.test(pre)) continue;
      sentences.push(part);
    }
    i = end;
  }
  return sentences;
}

function callEncloses(text, callee, name) {
  const ident = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b${callee}\\s*\\(`, 'g');
  for (let match = re.exec(text); match; match = re.exec(text)) {
    const open = match.index + match[0].length - 1;
    const end = matchCloser(text, open, '(', ')');
    if (new RegExp(`\\b${ident}\\b`).test(text.slice(open, end))) return true;
    if (end <= match.index) break;
    re.lastIndex = end;
  }
  return false;
}

/** Drops nested functions and nested catches so an inner binding cannot satisfy the outer catch. */
function outerText(body) {
  let out = '';
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === "'" || c === '"' || c === '`') {
      const end = skipString(body, i);
      out += body.slice(i, end);
      i = end;
      continue;
    }
    if (body.startsWith('//', i)) {
      const nl = body.indexOf('\n', i);
      i = nl < 0 ? body.length : nl + 1;
      out += '\n';
      continue;
    }
    if (body.startsWith('/*', i)) {
      const end = body.indexOf('*/', i + 2);
      i = end < 0 ? body.length : end + 2;
      out += ' ';
      continue;
    }
    if (isWord(body, i, 'function')) {
      const end = skipFunction(body, i);
      out += ' ';
      i = end;
      continue;
    }
    if (body.startsWith('=>', i)) {
      const end = skipArrow(body, i);
      out += ' ';
      i = end;
      continue;
    }
    if (isWord(body, i, 'catch')) {
      let prev = i - 1;
      while (prev >= 0 && /\s/.test(body[prev])) prev -= 1;
      if (prev >= 0 && body[prev] === '}') {
        i = skipNestedCatch(body, i);
        out += ' ';
        continue;
      }
    }
    out += c;
    i += 1;
  }
  return out;
}

/** Code with string and comment text removed, so a sentence cannot impersonate a binding. */
function stripLiterals(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') {
      const end = skipString(text, i);
      out += ' ';
      i = end;
      continue;
    }
    if (text.startsWith('//', i)) {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? text.length : nl + 1;
      out += '\n';
      continue;
    }
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      out += ' ';
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * This statement keeps its own catch binding. A sibling rethrow, a `.message` read,
 * a callee in another statement, or an enumerable `.cause =` assignment does not.
 */
function statementKeeps(statement, name, body) {
  if (!name) return false;
  const code = stripLiterals(statement);
  const ident = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\b(?:throw|return)\\s+${ident}\\b(?!\\s*\\.)`).test(code)) return true;
  if (new RegExp(`\\bcause\\s*:\\s*${ident}\\b`).test(code)) return true;
  if (name === 'cause' && /[{,]\s*cause\s*[,}]/.test(code)) return true;
  if (body && derivedCauseKeeps(code, body, name)) return true;
  if (callEncloses(code, 'Object\\.defineProperty', name) && /['"]cause['"]/.test(statement))
    return true;
  if (callEncloses(code, 'AggregateError', name)) return true;
  for (const callee of [
    'logRedactedErrorCause',
    'directTaskModeRecoveryError',
    'taskCheckpointRecoveryRefusal',
    'rethrowNanoHostOperationError',
    'vaultPathDiagnostic',
    'failure',
    'vaultFailure',
  ]) {
    if (callEncloses(code, callee, name)) return true;
  }
  return false;
}

/** `cause: alias` keeps the path when this catch assigned that alias from the binding. */
function derivedCauseKeeps(code, body, name) {
  const match = code.match(/\bcause\s*:\s*([A-Za-z_][A-Za-z0-9_]*)\b/);
  if (!match || match[1] === name) return false;
  const alias = match[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ident = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const source = stripLiterals(body);
  if (new RegExp(`\\b(?:let|const|var)\\s+${alias}\\s*=\\s*${ident}\\b`).test(source)) return true;
  if (new RegExp(`\\b${alias}\\s*=\\s*${ident}\\b`).test(source)) return true;
  return (
    new RegExp(`\\b${alias}\\s*=\\s*new\\s+AggregateError\\s*\\(`).test(source) &&
    callEncloses(source, 'AggregateError', name)
  );
}

/** Word immediately before a brace, skipping one condition's parentheses. */
function keywordBefore(text, braceIndex) {
  let k = braceIndex - 1;
  while (k >= 0 && /\s/.test(text[k])) k -= 1;
  if (k >= 0 && text[k] === ')') {
    let depth = 0;
    for (; k >= 0; k -= 1) {
      const c = text[k];
      if (c === "'" || c === '"' || c === '`') {
        const quote = c;
        k -= 1;
        while (k >= 0) {
          if (text[k] === '\\') {
            k -= 2;
            continue;
          }
          if (text[k] === quote) break;
          k -= 1;
        }
        continue;
      }
      if (c === ')') depth += 1;
      else if (c === '(') {
        depth -= 1;
        if (depth === 0) {
          k -= 1;
          break;
        }
      }
    }
    while (k >= 0 && /\s/.test(text[k])) k -= 1;
  }
  const end = k;
  while (k >= 0 && /[A-Za-z0-9_$]/.test(text[k])) k -= 1;
  return text.slice(k + 1, end + 1);
}

/** Drops completed if/else/loop/switch blocks. try and bare blocks stay; they are this path. */
function stripCompletedBlocks(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') {
      const end = skipString(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (text.startsWith('//', i)) {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? text.length : nl + 1;
      out += '\n';
      continue;
    }
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      out += ' ';
      continue;
    }
    if (c === '{') {
      const end = matchCloser(text, i, '{', '}');
      const closed = end < text.length || text[end - 1] === '}';
      if (closed) {
        const keyword = keywordBefore(text, i);
        if (
          keyword === 'if' ||
          keyword === 'else' ||
          keyword === 'for' ||
          keyword === 'while' ||
          keyword === 'switch'
        ) {
          out += ' ';
        } else {
          out += stripCompletedBlocks(text.slice(i + 1, end - 1));
        }
        i = end;
        continue;
      }
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * A returned response keeps the binding when that same path logs it or copies it into the record.
 * A throw is never kept this way: the thrown error has to carry the binding itself.
 */
function returnKeeps(body, statement, name) {
  if (!name) return false;
  const ident = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\b${ident}\\b`).test(stripLiterals(statement))) return true;
  const at = body.indexOf(statement);
  if (at < 0) return false;
  const prefix = stripCompletedBlocks(outerText(body.slice(0, at)));
  return (
    callEncloses(prefix, 'logRedactedErrorCause', name) ||
    callEncloses(prefix, 'projectOperationError', name)
  );
}

/** Direct `x.cause =` writes an enumerable cause. Comparisons are not assignments. */
function enumerableCauseLines(text) {
  const lines = [];
  const re = /\.cause\s*=(?!=)/g;
  for (let match = re.exec(text); match; match = re.exec(text)) {
    const line = text.slice(0, match.index).split('\n').length;
    const lineText = text.split('\n')[line - 1] ?? '';
    lines.push({ line, lineText });
  }
  return lines;
}

function routedEnumerableCause(rel, lineText) {
  if (
    rel.endsWith('apps/nanocore/src/runtime/worker-governance-turn-executor.ts') &&
    lineText.includes('refusal.cause = error')
  )
    return true;
  if (
    rel.endsWith('apps/nanocore/src/llm/gateway-execution.ts') &&
    lineText.includes('this.cause =')
  )
    return true;
  return (
    rel.endsWith('apps/nanocore/src/runtime/workspace-collect-wire.ts') &&
    lineText.includes('this.cause =')
  );
}

function isBareStringReturn(statement) {
  return /^\s*return\s+(?:'[^'\n]*'|"[^"\n]*"|`[^`\n]*`)\s*;?\s*$/.test(statement.trim());
}

/**
 * A catch that throws a new built-in error with a fixed message drops the cause, whatever the
 * message text. Spelling and punctuation do not decide this.
 */
function throwsFixedErrorMessage(statement) {
  return /\bnew\s+(?:AggregateError|EvalError|RangeError|ReferenceError|SyntaxError|TypeError|URIError|Error)\s*\(\s*['"`]/.test(
    statement
  );
}

function splitArgs(text) {
  const args = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let k = 0;
  while (k < text.length) {
    const c = text[k];
    if (c === "'" || c === '"' || c === '`') {
      k = skipString(text, k);
      continue;
    }
    if (text.startsWith('//', k)) {
      const nl = text.indexOf('\n', k);
      k = nl < 0 ? text.length : nl;
      continue;
    }
    if (text.startsWith('/*', k)) {
      const end = text.indexOf('*/', k + 2);
      k = end < 0 ? text.length : end + 2;
      continue;
    }
    if (c === '(') paren += 1;
    else if (c === ')') paren -= 1;
    else if (c === '[') bracket += 1;
    else if (c === ']') bracket -= 1;
    else if (c === '{') brace += 1;
    else if (c === '}') brace -= 1;
    else if (c === ',' && paren === 0 && bracket === 0 && brace === 0) {
      args.push(text.slice(start, k).trim());
      start = k + 1;
    }
    k += 1;
  }
  const tail = text.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

/** True when a top-level object literal passed to Object.assign has a cause key. */
function objectLiteralHasCauseKey(src) {
  const text = src.trim();
  if (!text.startsWith('{')) return false;
  const end = matchCloser(text, 0, '{', '}');
  if (end !== text.length && text.slice(end).trim() !== '') return false;
  for (const part of splitArgs(text.slice(1, end - 1))) {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let colon = -1;
    for (let k = 0; k < part.length; ) {
      const c = part[k];
      if (c === "'" || c === '"' || c === '`') {
        k = skipString(part, k);
        continue;
      }
      if (c === '(') paren += 1;
      else if (c === ')') paren -= 1;
      else if (c === '[') bracket += 1;
      else if (c === ']') bracket -= 1;
      else if (c === '{') brace += 1;
      else if (c === '}') brace -= 1;
      else if (c === ':' && paren === 0 && bracket === 0 && brace === 0) {
        colon = k;
        break;
      }
      k += 1;
    }
    const key = (colon < 0 ? part : part.slice(0, colon)).trim().replace(/^['"]|['"]$/g, '');
    if (key === 'cause') return true;
  }
  return false;
}

function assignCauseLines(text) {
  const lines = [];
  let i = 0;
  while (i < text.length) {
    const at = text.indexOf('Object.assign(', i);
    if (at < 0) break;
    const before = at > 0 ? text[at - 1] : '';
    if (/[A-Za-z0-9_$]/.test(before)) {
      i = at + 1;
      continue;
    }
    const open = at + 'Object.assign'.length;
    const end = matchCloser(text, open, '(', ')');
    const args = splitArgs(text.slice(open + 1, end - 1));
    if (args.some((arg) => objectLiteralHasCauseKey(arg))) {
      lines.push(text.slice(0, at).split('\n').length);
    }
    i = end > at ? end : at + 1;
  }
  return lines;
}

const violations = [];
const assignCauses = [];
const enumerableCauses = [];
for (const path of walk(root, [])) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    continue;
  }
  let blocks;
  try {
    blocks = catches(text);
  } catch {
    violations.push(`${relative(join(root, '..', '..', '..'), path)}:1 catch scan failed`);
    continue;
  }
  const rel = relative(join(root, '..', '..', '..'), path);
  for (const line of assignCauseLines(text)) assignCauses.push(`${rel}:${line}`);
  for (const hit of enumerableCauseLines(text)) {
    if (routedEnumerableCause(rel, hit.lineText)) continue;
    enumerableCauses.push(`${rel}:${hit.line}`);
  }
  // The governance executor owner is routed separately, including its replacement catches.
  if (rel.endsWith('apps/nanocore/src/runtime/worker-governance-turn-executor.ts')) continue;
  for (const block of blocks) {
    const name = bindingName(block.binding);
    let statements;
    try {
      statements = replacementStatements(block.body);
    } catch {
      violations.push(`${rel}:${block.line} catch scan failed`);
      continue;
    }
    for (const statement of statements) {
      if (
        (fixedSentences(statement).length === 0 && !throwsFixedErrorMessage(statement)) ||
        isBareStringReturn(statement)
      )
        continue;
      if (statementKeeps(statement, name, block.body)) continue;
      if (statement.trimStart().startsWith('return') && returnKeeps(block.body, statement, name))
        continue;
      const offset = block.body.indexOf(statement);
      const line =
        offset < 0 ? block.line : block.line + block.body.slice(0, offset).split('\n').length - 1;
      violations.push(`${rel}:${line}`);
    }
  }
}

if (violations.length > 0 || assignCauses.length > 0 || enumerableCauses.length > 0) {
  if (violations.length > 0) {
    console.error(
      `check-replaced-error-cause: ${violations.length} replaced errors drop their cause`
    );
    for (const item of violations) console.error(item);
  }
  if (assignCauses.length > 0) {
    console.error(
      `check-replaced-error-cause: ${assignCauses.length} Object.assign calls set cause`
    );
    for (const item of assignCauses) console.error(item);
  }
  if (enumerableCauses.length > 0) {
    console.error(
      `check-replaced-error-cause: ${enumerableCauses.length} enumerable cause assignments`
    );
    for (const item of enumerableCauses) console.error(item);
  }
  process.exit(1);
}
