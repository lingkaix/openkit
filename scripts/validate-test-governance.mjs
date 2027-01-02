#!/usr/bin/env node
/**
 * Static test-governance checks, the NanoCore raw-SQL write count for the convergence ratchet, and one TAP skip assertion for repository tests.
 *
 * The platform-interface rule is a bounded enumeration of named surfaces. It cannot catch platform dependence that uses other interfaces, and it does not claim completeness of that residual. The raw-SQL count covers literal semicolon-delimited INSERT, UPDATE, DELETE, and REPLACE statements at the same bounded sites. Dynamic SQL and trigger bodies stay outside it. A template substitution is an unknown expression; the literal spans around it stay visible to the counter.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import ts from 'typescript6';
import { changedFiles } from './changed-lines.mjs';
import { rootNodeInventory } from './release-tests.mjs';

const STORAGE_OWNER_TEST_ROOTS = ['apps/nanocore/src/storage/', 'packages/storage/'];
const STORAGE_TEST_SUPPORT = 'apps/nanocore/src/storage/test-support/';
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const NODE_TEST_NAME = /\.[cm]?jsx?$/u;
const NANOCORE_ROOT = 'apps/nanocore';
// Shared NanoCore test setup: test-support directories, fixtures and storage test-support modules.
const NANOCORE_SUPPORT_FILE =
  /(?:^|\/)test-support\/.*\.[cm]?[jt]sx?$|\.(?:fixture|test-support)\.[cm]?[jt]sx?$/u;
const NANOCORE_TEST_MAX_LINES = 3000;
const TEST_COMMAND_MAX_BUFFER = 64 * 1024 * 1024;
const IGNORED_DIRECTORIES = new Set(['.git', '.turbo', 'coverage', 'dist', 'node_modules', 'temp']);
const CHILD_PROCESS_CALLEES = new Set([
  'exec',
  'execFile',
  'execFileSync',
  'execSync',
  'fork',
  'spawn',
  'spawnSync',
]);
const CONTAINER_RUNTIMES = new Set(['docker', 'nerdctl', 'podman']);
const LINK_RESOLUTION_CALLEES = new Set([
  'readlink',
  'readlinkSync',
  'realpath',
  'realpathSync',
  'symlink',
  'symlinkSync',
]);
const PLATFORM_PATH_CALLEES = new Set([
  'access',
  'accessSync',
  'existsSync',
  'lstat',
  'lstatSync',
  'readFile',
  'readFileSync',
  'readdir',
  'readdirSync',
  'readlink',
  'readlinkSync',
  'stat',
  'statSync',
]);
const CONTAINER_SUBJECT_PRAGMA = '// openkit-test-container-subject';
const PLATFORM_POSIX_PRAGMA = '// openkit-test-platform: posix';
const PLATFORM_DIVERGENCE_PRAGMA = '// openkit-test-platform-divergence';
const HOST_PLACEMENT_PREFIX = /^bash\s+scripts\/test-env\.sh\s+host\b/u;
const OPENKIT_ENV_NAME = /^OPENKIT_[A-Z0-9_]+$/u;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]+=[^\s;|&<>]*$/u;
const SHELL_CALLEES = new Set(['exec', 'execSync']);
const UNATTRIBUTED_SKIP_SUMMARY =
  /^\s*(?:(?:Test Files|Tests)\s+(\d+)\s+skipped\b|ℹ\s+skipped\s+(\d+)\b)/gimu;
const PRE_RUN_BINARY_OPERATORS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
]);

/**
 * Validates static test-governance rules for one repository tree.
 *
 * Container-runtime and platform-interface findings are bounded syntactic conversions. Dockerfile text reads are allowed. The platform families do not cover dependence expressed through other interfaces.
 *
 * @param {string} root Repository or fixture root.
 * @returns {string[]} Stable file and line findings.
 */
export function validateTestGovernance(root) {
  const errors = [];
  const resolvedRoot = resolve(root);
  const hostMappedPaths = hostMappedTestPaths(resolvedRoot);
  for (const path of testFiles(resolvedRoot)) {
    const text = readFileSync(path, 'utf8');
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const containerSubject = containerSubjectPragmaHolds(text, hostMappedPaths, resolvedRoot, path);
    const platformFilePragma =
      hasExactPragma(text, PLATFORM_POSIX_PRAGMA) ||
      hasExactPragma(text, PLATFORM_DIVERGENCE_PRAGMA);
    const osBindings = nodeOsBindings(source);
    const relativePath = relative(resolvedRoot, path).split('\\').join('/');
    if (relativePath === 'apps/web/e2e/p6fix.spec.ts')
      errors.push(`${path}: retired phone fixture. Use p6-accept.spec.ts. Allowed modules: []`);
    const storageOwner = STORAGE_OWNER_TEST_ROOTS.some((prefix) => relativePath.startsWith(prefix));
    if (!storageOwner) errors.push(...storageTestSupportImports(path, relativePath, source));
    visit(source, (node) => {
      const access = testStorageAccess(node);
      if (!access) return;
      if (!storageOwner) {
        errors.push(finding(path, source, node, access.message));
      }
    });
    visit(source, (node) => {
      collectSkipFinding(errors, path, source, node);
      if (
        relativePath === 'apps/web/src/screens/workspace/workspace.test.tsx' &&
        (ts.isStringLiteralLike(node) || ts.isRegularExpressionLiteral(node)) &&
        /\b(?:agents\/pi\.agent|server)\.jsonc\b/u.test(node.text.replaceAll('\\', '')) &&
        ancestor(node, isFirstRunGuidance)
      ) {
        errors.push(
          finding(path, source, node, 'check first-run guidance through Server settings')
        );
      }
      if (!containerSubject) {
        const runtime = containerRuntimeInvocation(node);
        if (runtime) {
          errors.push(finding(path, source, node, `test invokes container runtime ${runtime}`));
        }
      }
      if (!platformFilePragma && !platformPredicateCovers(node)) {
        const family = platformInterfaceFamily(node, osBindings);
        if (family) errors.push(finding(path, source, node, family));
      }
    });
  }
  errors.push(...supportFindings(resolvedRoot));
  errors.push(...calendarFindings(resolvedRoot));
  const chat = join(resolvedRoot, 'apps/web/src/screens/chat');
  if (existsSync(chat)) {
    for (const file of sourceFiles(chat)) {
      const path = relative(chat, file).split('\\').join('/');
      if (path === 'GenerativePresentationView.overlap.test.tsx') {
        errors.push(
          `${file}: retired presentation fixture. Use GenerativePresentationView.test.tsx. Allowed modules: []`
        );
      } else if (
        path === 'render-parent.test.tsx' ||
        path === 'timeline/phone-stack.behavior.test.tsx'
      ) {
        errors.push(`${file}: retired synthetic timeline test. Allowed modules: []`);
      } else if (path.startsWith('timeline/')) {
        const text = readFileSync(file, 'utf8');
        const retiredExports =
          path === 'timeline/__fixtures__/tw9verify.tsx'
            ? ['Frame', 'queryOwner']
            : path === 'timeline/__fixtures__/tw57fix.tsx'
              ? ['deferred']
              : [];
        if (retiredExports.length) {
          const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
          for (const statement of source.statements) {
            let names;
            if (
              ts.isExportDeclaration(statement) &&
              statement.exportClause &&
              ts.isNamedExports(statement.exportClause)
            ) {
              names = statement.exportClause.elements.map((entry) => entry.name);
            } else if (statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
              names = ts.isVariableStatement(statement)
                ? statement.declarationList.declarations.map((entry) => entry.name)
                : [statement.name];
            } else continue;
            for (const name of names) {
              if (retiredExports.includes(name?.text)) {
                errors.push(
                  finding(
                    file,
                    source,
                    name,
                    `retired fixture export ${name.text}. Allowed modules: []`
                  )
                );
              }
            }
          }
        }
        const retired =
          /\b(?:textFrames|admissionGaps|settledOpeningAnchor|keepsUnreadMark|TIMELINE_READ_GAPS|classifyRunError|referenceTitle)\b/u.exec(
            text
          );
        if (retired)
          errors.push(`${file}: retired timeline helper ${retired[0]}. Allowed modules: []`);
      }
    }
  }
  return errors;
}

/** Physical line count as `wc -l` reports it for a newline-terminated file. */
function physicalLines(text) {
  if (text.length === 0) return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

/**
 * Measures the non-blocking test-file size trend: NanoCore test files over NANOCORE_TEST_MAX_LINES
 * and their total excess lines. File size alone is not a violation — the owner rule prefers a
 * larger cohesive file over arbitrary splitting. This count exists so the debt shape stays visible
 * as it shrinks.
 *
 * @param {string} root Repository or fixture root.
 * @returns {{ files: number, excessLines: number }} Trend counts.
 */
export function testFileLineTrend(root) {
  const resolvedRoot = resolve(root);
  let files = 0;
  let excessLines = 0;
  for (const path of testFiles(resolvedRoot)) {
    const relativePath = relative(resolvedRoot, path).split('\\').join('/');
    if (!relativePath.startsWith(`${NANOCORE_ROOT}/`)) continue;
    const excess = physicalLines(readFileSync(path, 'utf8')) - NANOCORE_TEST_MAX_LINES;
    if (excess > 0) {
      files += 1;
      excessLines += excess;
    }
  }
  return { files, excessLines };
}

/** Whether one node loads a module of the test support of the storage owner. */
function importsStorageTestSupport(relativePath, node) {
  const specifier =
    ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
      ? node.moduleSpecifier
      : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
        ? node.arguments[0]
        : undefined;
  return (
    specifier !== undefined &&
    ts.isStringLiteralLike(specifier) &&
    posix.join(posix.dirname(relativePath), specifier.text).startsWith(STORAGE_TEST_SUPPORT)
  );
}

function storageTestSupportImports(path, relativePath, source) {
  const errors = [];
  visit(source, (node) => {
    if (importsStorageTestSupport(relativePath, node))
      errors.push(
        finding(
          path,
          source,
          node,
          'test outside the storage owner uses its test support; use a public operation or an owner operation'
        )
      );
  });
  return errors;
}

/** Checks shared setup, including nested worker modules that are not test files. */
function supportFindings(resolvedRoot) {
  const base = join(resolvedRoot, NANOCORE_ROOT);
  if (!existsSync(base)) return [];
  const result = [];
  for (const path of sourceFiles(base)) {
    const relativePath = relative(resolvedRoot, path).split('\\').join('/');
    if (TEST_FILE.test(path) || !NANOCORE_SUPPORT_FILE.test(relativePath)) continue;
    const storageOwner = STORAGE_OWNER_TEST_ROOTS.some((prefix) => relativePath.startsWith(prefix));
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    visit(source, (node) => {
      if (ts.isIdentifier(node) && /^(?:useModelProvider|oneWorkerPerSandbox)$/u.test(node.text)) {
        result.push(finding(path, source, node, `retired setup helper ${node.text}`));
      }
      if (storageOwner) return;
      if (testStorageAccess(node) || importsStorageTestSupport(relativePath, node)) {
        result.push(
          finding(
            path,
            source,
            node,
            'test support reads storage around its owner; use an owner operation or a named owner read, or keep it under the storage owner'
          )
        );
      }
    });
  }
  return result;
}

/**
 * Returns the outer verb of each literal top-level SQLite statement.
 *
 * This is a bounded lexer for the ratchet, not a SQL parser. It skips quoted text, quoted identifiers, and comments; substitutions in templates are unknown expressions, never SQL verbs. CREATE [TEMP|TEMPORARY] TRIGGER stays one statement until an END that starts a body statement, after BEGIN or a body semicolon, and is followed by a semicolon or the end of the literal.
 */
function sqlStatementVerbs(statement) {
  const tokens = sqlTokens(statement);
  const verbs = [];
  let current = [];
  let trigger = null;
  const finishStatement = () => {
    const verb = classifySqlStatement(current);
    if (verb) verbs.push(verb);
    current = [];
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (trigger) {
      if (trigger.phase === 'header') {
        if (token.type === 'word' && token.text === 'BEGIN') {
          trigger.phase = 'body';
          trigger.statementStart = true;
        }
        continue;
      }
      if (trigger.statementStart && token.type === 'word' && token.text === 'END') {
        const next = tokens[index + 1];
        if (!next || next.type === 'semicolon') {
          trigger = null;
          if (next?.type === 'semicolon') index += 1;
          continue;
        }
      }
      trigger.statementStart = token.type === 'semicolon';
      continue;
    }

    if (token.type === 'semicolon') {
      finishStatement();
      continue;
    }
    current.push(token);
    if (isCreateTriggerPrefix(current)) {
      verbs.push('CREATE');
      current = [];
      trigger = { phase: 'header', statementStart: false };
    }
  }
  if (!trigger) finishStatement();
  return verbs;
}

/** Tokenizes literal SQL while consuming comments, strings, and quoted identifiers. */
function sqlTokens(statement) {
  const tokens = [];
  let word = '';
  const flushWord = () => {
    if (word) tokens.push({ type: 'word', text: word.toUpperCase() });
    word = '';
  };
  let index = 0;
  while (index < statement.length) {
    const char = statement[index];
    if (/[A-Za-z0-9_]/u.test(char)) {
      word += char;
      index += 1;
      continue;
    }
    flushWord();
    if (char === '-' && statement[index + 1] === '-') {
      const end = statement.indexOf('\n', index + 2);
      index = end === -1 ? statement.length : end + 1;
      continue;
    }
    if (char === '/' && statement[index + 1] === '*') {
      const end = statement.indexOf('*/', index + 2);
      index = end === -1 ? statement.length : end + 2;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      index = consumeQuoted(statement, index, char, char);
      tokens.push({ type: 'atom' });
      continue;
    }
    if (char === '[') {
      index = consumeQuoted(statement, index, ']', ']');
      tokens.push({ type: 'atom' });
      continue;
    }
    if (char === ';') tokens.push({ type: 'semicolon' });
    else if (char === '(') tokens.push({ type: 'open' });
    else if (char === ')') tokens.push({ type: 'close' });
    else if (char === ',') tokens.push({ type: 'comma' });
    index += 1;
  }
  flushWord();
  return tokens;
}

/** Consumes one quoted SQL span, including the SQLite doubled-delimiter escape form. */
function consumeQuoted(statement, start, endMarker, escapeMarker) {
  let index = start + 1;
  while (index < statement.length) {
    if (statement[index] === endMarker) {
      if (statement[index + 1] === escapeMarker && statement[index + 1] === endMarker) {
        index += 2;
      } else {
        return index + 1;
      }
    } else {
      index += 1;
    }
  }
  return index;
}

/** Returns whether the tokens seen so far are the prefix of a SQLite trigger definition. */
function isCreateTriggerPrefix(tokens) {
  if (tokens.some((token) => token.type !== 'word')) return false;
  const words = tokens.map((token) => token.text);
  return (
    (words.length === 2 && words[0] === 'CREATE' && words[1] === 'TRIGGER') ||
    (words.length === 3 &&
      words[0] === 'CREATE' &&
      (words[1] === 'TEMP' || words[1] === 'TEMPORARY') &&
      words[2] === 'TRIGGER')
  );
}

/** Classifies one semicolon-delimited statement, following a CTE prefix to its outer verb. */
function classifySqlStatement(tokens) {
  if (!tokens.length || tokens[0].type !== 'word') return null;
  if (tokens[0].text !== 'WITH') return tokens[0].text;
  return cteOuterVerb(tokens);
}

/** Finds the outer verb after SQLite WITH clause items without treating their inner SELECTs as the statement verb. */
function cteOuterVerb(tokens) {
  const wordAt = (index) => (tokens[index]?.type === 'word' ? tokens[index].text : null);
  const skipGroup = (index) => {
    if (tokens[index]?.type !== 'open') return -1;
    let depth = 0;
    for (; index < tokens.length; index += 1) {
      if (tokens[index].type === 'open') depth += 1;
      else if (tokens[index].type === 'close') {
        depth -= 1;
        if (depth === 0) return index + 1;
      }
    }
    return -1;
  };

  let index = 1;
  if (wordAt(index) === 'RECURSIVE') index += 1;
  while (index < tokens.length) {
    if (!['word', 'atom'].includes(tokens[index]?.type)) return null;
    index += 1;
    if (tokens[index]?.type === 'open') {
      index = skipGroup(index);
      if (index === -1) return null;
    }
    if (wordAt(index) !== 'AS') return null;
    index += 1;
    if (wordAt(index) === 'NOT' && wordAt(index + 1) === 'MATERIALIZED') index += 2;
    else if (wordAt(index) === 'MATERIALIZED') index += 1;
    index = skipGroup(index);
    if (index === -1) return null;
    if (tokens[index]?.type === 'comma') {
      index += 1;
      continue;
    }
    return wordAt(index);
  }
  return null;
}

const SQL_STATEMENT_VERB =
  /^(?:SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|PRAGMA|BEGIN|COMMIT|ROLLBACK|REPLACE|ATTACH|VACUUM)$/u;

/** Counts literal INSERT, UPDATE, DELETE, and REPLACE statements in one SQL string. */
function sqlWriteStatementCount(statement) {
  return sqlStatementVerbs(statement).filter((verb) =>
    /^(?:INSERT|UPDATE|DELETE|REPLACE)$/u.test(verb)
  ).length;
}

/** Classifies one literal SQL node. Substitutions are not verbs, and a non-SQL string is not raw SQL. */
function rawSqlFromLiteral(message, literalNode) {
  const statement = sqlLiteralText(literalNode);
  const verbs = sqlStatementVerbs(statement);
  const writeCount = sqlWriteStatementCount(statement);
  if (writeCount === 0 && !verbs.some((verb) => SQL_STATEMENT_VERB.test(verb))) return null;
  return { kind: 'rawSql', message, writeCount };
}

/** Reconstructs the literal spans of a SQL string or template, with substitutions as unknown expressions. */
function sqlLiteralText(node) {
  if (!ts.isTemplateExpression(node)) return node.text;
  return node.head.text + node.templateSpans.map((span) => ` ${span.literal.text}`).join('');
}

/** Finds named direct SQLite surfaces, not inert SQL examples or general owner operations. */
function testStorageAccess(node) {
  const internalHandle = (message) => ({ kind: 'internalHandle', message, write: false });
  if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
    const specifier = node.moduleSpecifier;
    if (
      ts.isStringLiteral(specifier) &&
      /(?:^|\/)(?:better-sqlite3|node:sqlite)$/u.test(specifier.text)
    ) {
      return internalHandle('test imports an internal SQLite handle; use the storage owner');
    }
  }
  const member = ts.isPropertyAccessExpression(node)
    ? node.name.text
    : ts.isElementAccessExpression(node) &&
        node.argumentExpression &&
        ts.isStringLiteral(node.argumentExpression)
      ? node.argumentExpression.text
      : null;
  if (member === 'sqlite') {
    return internalHandle('test accesses an internal SQLite handle; use the storage owner');
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : '';
    if (/^(?:open|bind)(?:Core|Workspace|User|LightApp)(?:Db|Sqlite)$/u.test(name)) {
      return internalHandle('test opens an internal SQLite handle; use the storage owner');
    }
    const input = node.arguments[0];
    if (
      ts.isPropertyAccessExpression(callee) &&
      !ts.isRegularExpressionLiteral(callee.expression) &&
      ['prepare', 'exec'].includes(name) &&
      input &&
      (ts.isStringLiteralLike(input) || ts.isTemplateExpression(input))
    ) {
      return rawSqlFromLiteral('test executes raw SQL outside a storage owner', input);
    }
  }
  if (
    ts.isTaggedTemplateExpression(node) &&
    ((ts.isIdentifier(node.tag) && node.tag.text === 'sql') ||
      (ts.isPropertyAccessExpression(node.tag) && node.tag.name.text === 'sql'))
  ) {
    return rawSqlFromLiteral('test uses raw SQL outside a storage owner', node.template);
  }
  return null;
}

const REVIEW_NAME =
  /\b(?:(?:ENG|SUP)-[\w-]+|A-[A-Z]{3}-\d+|f\d+-[\w-]+|(?:round|finding)[ -]\d+)\b|-1\d{3}(?=\)|$)/iu;
const CONFIG_FILE = /(?:^|[/\\])(?:config(?:[/\\]|$)|catalog\.json$)|\.jsonc$/iu;

/** Resolve local literal inputs without conflating names reused in different tests. */
function setupInputs(source) {
  const scopes = new Map();
  const aliases = new Map();
  visit(source, (node) => {
    if (ts.isImportSpecifier(node) && node.propertyName)
      aliases.set(node.name.text, node.propertyName.text);
    if (
      !ts.isVariableDeclaration(node) ||
      !ts.isIdentifier(node.name) ||
      !node.initializer ||
      !(node.parent.flags & ts.NodeFlags.Const)
    )
      return;
    const scope = ancestor(node, (item) => ts.isBlock(item) || ts.isSourceFile(item));
    if (!scopes.has(scope)) scopes.set(scope, new Map());
    scopes.get(scope).set(node.name.text, node.initializer);
  });
  function initializer(node) {
    if (!ts.isIdentifier(node)) return node;
    const scope = ancestor(node, (item) => scopes.get(item)?.has(node.text));
    return scopes.get(scope)?.get(node.text) ?? node;
  }
  function values(input, seen = new Set()) {
    if (!input || seen.has(input)) return [];
    seen.add(input);
    const resolved = initializer(input);
    if (resolved !== input) return values(resolved, seen);
    if (ts.isCallExpression(input) && ['join', 'resolve'].includes(calleeName(input)))
      return input.arguments.flatMap((arg) => values(arg, seen));
    if (ts.isStringLiteralLike(input) || ts.isTemplateExpression(input))
      return [{ node: input, text: sqlLiteralText(input) }];
    return [];
  }
  return { aliases, values, initializer };
}

/** A title belongs to the declaration, never to its callback or the table passed to each. */
function isCaseTitle(expr, aliases) {
  if (ts.isIdentifier(expr))
    return ['it', 'test', 'describe'].includes(aliases.get(expr.text) ?? expr.text);
  if (ts.isPropertyAccessExpression(expr))
    return (
      ['only', 'skip', 'concurrent', 'serial', 'todo', 'fails', 'describe'].includes(
        expr.name.text
      ) && isCaseTitle(expr.expression, aliases)
    );
  if (ts.isCallExpression(expr) || ts.isTaggedTemplateExpression(expr)) {
    const member = ts.isCallExpression(expr) ? expr.expression : expr.tag;
    return (
      ts.isPropertyAccessExpression(member) &&
      ['each', 'skipIf', 'runIf'].includes(member.name.text) &&
      isCaseTitle(member.expression, aliases)
    );
  }
  return false;
}

/** Accept only a trailing, nonempty reason after this write, never a waiver on a neighbouring line. */
function damageReason(source, call) {
  const expression = ts.isAwaitExpression(call.parent) ? call.parent : call;
  const end = ts.isExpressionStatement(expression.parent) ? expression.parent.end : expression.end;
  return ts
    .getTrailingCommentRanges(source.text, end)
    ?.some(
      ({ pos, end: stop }) =>
        !source.text.slice(end, pos).includes('\n') &&
        /^\/\/\s*write-time-exception:\s*\S/u.test(source.text.slice(pos, stop))
    );
}

/** The old whole-tree checks still apply even when a changed storage write has a damage reason. */
function setupFindings({ path, text, lines, newName }) {
  const errors = [];
  const name = path
    .split('/')
    .at(-1)
    .replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/u, '');
  if (newName && REVIEW_NAME.test(name))
    errors.push(`${path}:1: W3 use a behaviour filename and put review references in comments`);
  if (!lines.size) return errors;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const { aliases, values, initializer } = setupInputs(source);
  const line = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;
  const changed = (node) => {
    const last = line(node.end - 1);
    for (let i = line(node.getStart(source)); i <= last; i++) if (lines.has(i)) return i;
  };
  const support = /(?:^|\/)test-support\//u.test(path);
  visit(source, (call) => {
    if (!ts.isCallExpression(call) || !call.arguments.length) return;
    const input = call.arguments[0];
    const verb = calleeName(call);
    const method = aliases.get(verb) ?? verb;
    if (isCaseTitle(call.expression, aliases)) {
      for (const value of values(input)) {
        const at = changed(value.node) ?? changed(input);
        if (at && REVIEW_NAME.test(value.text))
          errors.push(
            `${path}:${at}: W3 use a behaviour title and put review references in comments`
          );
      }
      return;
    }
    if (support) return;
    const sql =
      ['prepare', 'exec', 'run'].includes(method) &&
      ts.isPropertyAccessExpression(call.expression) &&
      !ts.isRegularExpressionLiteral(call.expression.expression) &&
      !(method === 'run' && calleeName(initializer(call.expression.expression)) === 'prepare');
    if (!sql && !['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync'].includes(method))
      return;
    const write =
      method === 'prepare' &&
      ts.isPropertyAccessExpression(call.parent) &&
      call.parent.name.text === 'run' &&
      ts.isCallExpression(call.parent.parent)
        ? call.parent.parent
        : call;
    const inputs = values(input);
    const forbidden = inputs.some(({ text }) =>
      sql
        ? sqlStatementVerbs(text).some((v) => /^(INSERT|UPDATE|DELETE|REPLACE|ALTER)$/u.test(v))
        : CONFIG_FILE.test(text)
    );
    if (!forbidden || damageReason(source, write)) return;
    const at = changed(write) ?? inputs.map(({ node }) => changed(node)).find(Boolean);
    if (at)
      errors.push(
        `${path}:${at}: ` +
          (sql
            ? 'W1 use an owner operation for row setup'
            : 'W2 use config.apply or an owner helper for configuration')
      );
  });
  return errors;
}

/** Returns whether one repository-relative test path belongs to the NanoCore write ratchet. */
function isRatchetedNanoCoreTest(relativePath) {
  return (
    relativePath.startsWith('apps/nanocore/') &&
    !relativePath.startsWith('apps/nanocore/src/storage/')
  );
}

/** Counts literal INSERT, UPDATE, DELETE, and REPLACE statements in non-owner NanoCore tests. */
export function scanNanoCoreRawSqlWrites(root) {
  const resolvedRoot = resolve(root);
  let count = 0;
  for (const path of testFiles(resolvedRoot)) {
    const relativePath = relative(resolvedRoot, path).split('\\').join('/');
    if (!isRatchetedNanoCoreTest(relativePath)) continue;
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    visit(source, (node) => {
      const access = testStorageAccess(node);
      if (access?.kind === 'rawSql') count += access.writeCount;
    });
  }
  return count;
}

/** Runs one test command exactly once and returns runner-governance failures. */
export function runTestSuite(options) {
  return executeTestSuite(options).errors;
}

/** Executes one command and retains its output for the CLI projection. */
function executeTestSuite(options) {
  const command = options.command ?? [];
  if (!Array.isArray(command) || command.length === 0) {
    return { errors: ['A test command is required.'], stderr: '', stdout: '' };
  }
  const result = spawnSync(command[0], command.slice(1), {
    cwd: options.cwd ?? process.cwd(),
    encoding: 'utf8',
    env: options.env ?? process.env,
    maxBuffer: TEST_COMMAND_MAX_BUFFER,
  });
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  const errors = [];
  if (result.error) errors.push(`Test command failed to start: ${result.error.message}`);
  if (result.signal) errors.push(`Test command ended from signal ${result.signal}.`);
  if (result.status !== null && result.status !== 0) {
    errors.push(`Test command exited with status ${result.status}.`);
  }
  const cwd = options.cwd ?? process.cwd();
  const declarations = options.allowedSkipDeclarations ?? declaredSkipNames(cwd);
  const discoveredTestFiles = options.discoveredTestFiles ?? relativeTestFiles(cwd);
  // Reporter decoration must not hide skips; retain raw streams for the CLI.
  const output = stripVTControlCharacters(`${stdout}\n${stderr}`);
  for (const name of reportedTapSkipNames(output)) {
    if (!fileBoundSkipIsAllowed(hierarchyParts(name), declarations, discoveredTestFiles)) {
      errors.push(`Test suite reported undeclared skip: ${name}`);
    }
  }
  const unattributedSkipped = unattributedSkippedCount(output);
  if (unattributedSkipped > 0) {
    errors.push(
      `Test suite reported ${unattributedSkipped} skipped test(s) that cannot be attributed to a declared pre-run opt-in`
    );
  }
  return { errors, stderr, stdout };
}

/** Returns the source files beneath one directory without generated trees, JavaScript and TypeScript by default. */
function sourceFiles(root, extension = /\.[cm]?[jt]sx?$/u) {
  const files = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) pending.push(resolve(directory, entry.name));
      } else if (entry.isFile() && extension.test(entry.name)) {
        files.push(resolve(directory, entry.name));
      }
    }
  }
  return files.sort();
}

/**
 * A fixed date or time that is still to come passes one day, and the same test can then give another answer. A date that
 * has passed stays passed, and nobody waits for the last decade of the century. This rule only becomes weaker with
 * time, so the calendar alone never turns it red.
 */
function calendarFindings(root) {
  const now = Date.now();
  // A date without a time lasts until the end of its day.
  const passes = (date, time = 'T23:59:59.999Z') => Date.parse(date + time);
  return sourceFiles(root, /\.(?:[cm]?[jt]sx?|py)$/u)
    .filter((path) =>
      /\.(?:test|spec)\.|[-./]test-support[./]|[./]fixtures?[./]|\/(?:tests|e2e)\//u.test(
        `/${relative(root, path).split('\\').join('/')}`
      )
    )
    .flatMap((path) =>
      readFileSync(path, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          [
            ...line.matchAll(
              /\b(20\d\d-[01]\d-[0-3]\d)(T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?/gu
            ),
          ]
            .filter(([, date, time]) => passes(date, time) > now && date < '2090')
            .map(
              ([date]) =>
                `${path}:${index + 1}: ${date} will pass. Use a past date, a time from the clock of the test, or 2099`
            )
        )
    );
}

/** Returns test files beneath one repository root without following generated dependency trees. */
function testFiles(root) {
  const files = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) pending.push(resolve(directory, entry.name));
      } else if (entry.isFile() && TEST_FILE.test(entry.name)) {
        files.push(resolve(directory, entry.name));
      }
    }
  }
  return files.sort();
}

/** Whether a source loads the Node test runner by a literal import, dynamic import or require. */
function loadsNodeTest(source) {
  return ts
    .preProcessFile(source, true, true)
    .importedFiles.some(({ fileName }) => fileName === 'node:test');
}

/** Refuses a Node test file that routine CI does not run exactly once. Vitest and Playwright select the other tests. */
function nodeRunnerFindings(root) {
  const { files, host } = rootNodeInventory(root);
  const selected = [...files, ...host.map((entry) => entry.file)];
  return relativeTestFiles(root)
    .filter(
      (file) => NODE_TEST_NAME.test(file) || loadsNodeTest(readFileSync(join(root, file), 'utf8'))
    )
    .filter((file) => selected.filter((entry) => entry === file).length !== 1)
    .map((file) => `${file}: routine CI must run this Node test file exactly once`);
}

/** Visits every syntax node in source order. */
function visit(node, callback) {
  callback(node);
  ts.forEachChild(node, (child) => visit(child, callback));
}

/** Returns the property name invoked by one call expression. */
function callMember(node) {
  return ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : null;
}

/** Finds the nearest ancestor matching one TypeScript predicate. */
function ancestor(node, predicate) {
  let current = node.parent;
  while (current) {
    if (predicate(current)) return current;
    current = current.parent;
  }
  return null;
}

/** File names are valid configuration fixtures outside the Web first-run instructions. */
function isFirstRunGuidance(node) {
  if (ts.isFunctionDeclaration(node)) return node.name?.text === 'expectWelcome';
  if (calleeName(node) !== 'describe') return false;
  const title = node.arguments[0];
  return title && ts.isStringLiteralLike(title) && /^First run\b/u.test(title.text);
}

/** Collects one anti-skip finding for a skip, skipIf, or runIf call. */
function collectSkipFinding(errors, path, source, node) {
  if (!ts.isCallExpression(node)) return;
  const member = callMember(node);
  if (member !== 'skip' && member !== 'skipIf' && member !== 'runIf') return;
  if (member === 'skipIf' || member === 'runIf') {
    const condition = node.arguments[0];
    if (!condition || !isDeclaredPreRunCondition(condition)) {
      errors.push(
        finding(
          path,
          source,
          node,
          `${member} requires a pre-run platform or OPENKIT_* opt-in declaration`
        )
      );
    }
    return;
  }
  const catchClause = ancestor(node, ts.isCatchClause);
  if (catchClause) {
    errors.push(finding(path, source, node, 'skip is reachable from a caught runtime error'));
    return;
  }
  let guarded = false;
  for (let current = node.parent; current; current = current.parent) {
    if (!ts.isIfStatement(current)) continue;
    guarded = true;
    if (!isDeclaredPreRunCondition(current.expression)) {
      errors.push(
        finding(path, source, node, 'skip is conditioned on a runtime result or capability probe')
      );
      return;
    }
  }
  if (guarded) return;
  errors.push(finding(path, source, node, 'skip lacks a declared pre-run opt-in'));
}

/** Recognizes a pre-run condition composed only of bounded inputs, literals, and operators. */
function isDeclaredPreRunCondition(node) {
  return isPreRunExpressionShape(node) && containsBoundedPreRunInput(node);
}

/** Returns whether one expression uses only bounded pre-run inputs, literals, and operators. */
function isPreRunExpressionShape(node) {
  if (!node) return false;
  if (ts.isParenthesizedExpression(node)) return isPreRunExpressionShape(node.expression);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return isPreRunExpressionShape(node.operand);
  }
  if (ts.isBinaryExpression(node)) {
    return (
      PRE_RUN_BINARY_OPERATORS.has(node.operatorToken.kind) &&
      isPreRunExpressionShape(node.left) &&
      isPreRunExpressionShape(node.right)
    );
  }
  if (isPreRunLiteral(node)) return true;
  if (isProcessProperty(node, 'platform')) return true;
  return isOpenkitEnvAccess(node);
}

/** Returns whether one expression names process.platform or process.env.OPENKIT_*. */
function containsBoundedPreRunInput(node) {
  let found = false;
  visit(node, (child) => {
    if (isProcessProperty(child, 'platform') || isOpenkitEnvAccess(child)) found = true;
  });
  return found;
}

/** Returns whether one node is a literal permitted in a pre-run predicate. */
function isPreRunLiteral(node) {
  return (
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(node) && node.text === 'undefined')
  );
}

/** Returns whether one node is `process.env.OPENKIT_*` or `process.env['OPENKIT_*']`. */
function isOpenkitEnvAccess(node) {
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'process' &&
    node.expression.name.text === 'env' &&
    OPENKIT_ENV_NAME.test(node.name.text)
  ) {
    return true;
  }
  return (
    ts.isElementAccessExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'process' &&
    node.expression.name.text === 'env' &&
    node.argumentExpression !== undefined &&
    ts.isStringLiteralLike(node.argumentExpression) &&
    OPENKIT_ENV_NAME.test(node.argumentExpression.text)
  );
}

/** Returns whether one source file contains an exact one-line pragma. */
function hasExactPragma(text, pragma) {
  return text.split(/\r?\n/u).includes(pragma);
}

/** Collects test paths named in arguments of an anchored `bash scripts/test-env.sh host` script. */
function hostMappedTestPaths(root) {
  const manifestPath = join(root, 'package.json');
  if (!existsSync(manifestPath)) return new Set();
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return new Set();
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest))
    return new Set();
  const paths = new Set();
  for (const command of Object.values(manifest.scripts ?? {})) {
    if (typeof command !== 'string' || !HOST_PLACEMENT_PREFIX.test(command)) continue;
    const argumentText = command.replace(HOST_PLACEMENT_PREFIX, '');
    const hostArguments = argumentText.split(/\s*(?:&&|\|\||;|&|\|)\s*/u)[0] ?? '';
    for (const token of hostArguments.split(/\s+/u)) {
      const mapped = token.replace(/^\.\//u, '');
      if (TEST_FILE.test(mapped)) paths.add(mapped.split('\\').join('/'));
    }
  }
  return paths;
}

/** Returns whether exact container-subject pragma is backed by a host-placed root script naming this file. */
function containerSubjectPragmaHolds(text, hostMappedPaths, root, path) {
  if (!hasExactPragma(text, CONTAINER_SUBJECT_PRAGMA)) return false;
  const relativePath = relative(root, path).split('\\').join('/');
  return hostMappedPaths.has(relativePath);
}

/** Counts unnamed Vitest or Node spec skips, which cannot prove file-bound authorization. */
function unattributedSkippedCount(output) {
  let skipped = 0;
  for (const match of output.matchAll(UNATTRIBUTED_SKIP_SUMMARY)) {
    skipped = Math.max(skipped, Number(match[1] ?? match[2] ?? 0));
  }
  return skipped;
}

/** Reads TAP and Turbo-prefixed tap-flat skip titles from one suite's combined output. */
function reportedTapSkipNames(output) {
  const names = [];
  for (const line of output.split(/\r?\n/u)) {
    const stripped = line.replace(/^(?:[^:\s]+:)+\s+/u, '');
    const match = /^(?:ok|not ok)\s+\d+\s+-\s+(.+?)\s+#\s+SKIP\b/u.exec(stripped);
    if (match?.[1]) names.push(match[1].trim());
  }
  return names;
}

/** Splits one TAP skip title into `>`-separated hierarchy components. */
function hierarchyParts(name) {
  return name
    .split(/\s*>\s*/u)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Authorizes a TAP skip only when a reporter suffix uniquely matches one discovered test file. */
function fileBoundSkipIsAllowed(parts, declarations, discoveredTestFiles) {
  if (!Array.isArray(declarations) || declarations.length === 0) return false;
  if (!Array.isArray(discoveredTestFiles) || discoveredTestFiles.length === 0) return false;
  const reporterFiles = parts
    .map((part) => part.replace(/^\.\//u, '').split('\\').join('/'))
    .filter((part) => TEST_FILE.test(part));
  if (reporterFiles.length === 0) return false;
  const matchedFiles = new Set();
  for (const reporterFile of reporterFiles) {
    const matches = discoveredTestFiles.filter((file) => pathSuffixMatch(file, reporterFile));
    if (matches.length !== 1) return false;
    matchedFiles.add(matches[0]);
  }
  if (matchedFiles.size !== 1) return false;
  const file = [...matchedFiles][0];
  const names = new Set(
    declarations
      .filter((declaration) => declaration.file === file)
      .map((declaration) => declaration.name)
  );
  const titleParts = parts.filter(
    (part) => !TEST_FILE.test(part.replace(/^\.\//u, '').split('\\').join('/'))
  );
  return titleParts.some((part) => names.has(part));
}

/** Returns whether one discovered path suffix-matches a reporter file component. */
function pathSuffixMatch(discoveredFile, reporterFile) {
  const discovered = discoveredFile.split('\\').join('/');
  const reporter = reporterFile.replace(/^\.\//u, '').split('\\').join('/');
  return (
    discovered === reporter ||
    discovered.endsWith(`/${reporter}`) ||
    reporter.endsWith(`/${discovered}`)
  );
}

/** Returns whether a skipIf/runIf platform predicate covers this node's test or suite subtree. */
function platformPredicateCovers(node) {
  let current = node;
  while (current.parent) {
    const parent = current.parent;
    if (ts.isCallExpression(parent)) {
      const member = callMember(parent);
      if ((member === 'skipIf' || member === 'runIf') && isPlatformPredicate(parent.arguments[0])) {
        return true;
      }
      const callee = parent.expression;
      if (
        ts.isCallExpression(callee) &&
        (callMember(callee) === 'skipIf' || callMember(callee) === 'runIf') &&
        isPlatformPredicate(callee.arguments[0]) &&
        isFunctionLike(current)
      ) {
        return true;
      }
    }
    current = parent;
  }
  return false;
}

/** Returns whether one condition is a wholly pre-run predicate that names process.platform. */
function isPlatformPredicate(node) {
  return Boolean(node) && isDeclaredPreRunCondition(node) && containsProcessPlatform(node);
}

/** Returns whether one expression tree contains `process.platform`. */
function containsProcessPlatform(node) {
  let found = false;
  visit(node, (child) => {
    if (isProcessProperty(child, 'platform')) found = true;
  });
  return found;
}

/** Returns whether one node is a function expression used as a test or suite callback. */
function isFunctionLike(node) {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

/** Collects imported and namespaced node:os platform and arch bindings. */
function nodeOsBindings(source) {
  const names = new Set();
  const namespaces = new Set();
  visit(source, (node) => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteralLike(node.moduleSpecifier)) return;
    if (node.moduleSpecifier.text !== 'node:os' && node.moduleSpecifier.text !== 'os') return;
    const clause = node.importClause;
    if (!clause) return;
    if (clause.name) namespaces.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (!bindings) return;
    if (ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
      return;
    }
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (imported === 'arch' || imported === 'platform') names.add(element.name.text);
    }
  });
  return { names, namespaces };
}

/** Returns the identifier or property name invoked by one call expression. */
function calleeName(node) {
  if (!ts.isCallExpression(node)) return null;
  if (ts.isIdentifier(node.expression)) return node.expression.text;
  if (ts.isPropertyAccessExpression(node.expression)) return node.expression.name.text;
  return null;
}

/** Returns a literal docker, podman, or nerdctl command executed through child_process. */
function containerRuntimeInvocation(node) {
  const callee = calleeName(node);
  if (!CHILD_PROCESS_CALLEES.has(callee ?? '')) return null;
  const command = node.arguments[0];
  if (!command || !ts.isStringLiteralLike(command)) return null;
  const text = command.text.trim();
  if (SHELL_CALLEES.has(callee)) return shellContainerRuntime(text);
  return pathContainerRuntime(text);
}

/** Returns a container runtime named by a literal executable path. */
function pathContainerRuntime(text) {
  const base = posix.basename(text.replace(/\\/g, '/'));
  return CONTAINER_RUNTIMES.has(base) ? base : null;
}

/** Returns a container runtime from a shell string after bounded leading NAME=value tokens. */
function shellContainerRuntime(text) {
  const tokens = text.split(/\s+/u).filter(Boolean);
  let index = 0;
  while (index < tokens.length && ENV_ASSIGNMENT.test(tokens[index])) index += 1;
  if (index >= tokens.length) return null;
  return pathContainerRuntime(tokens[index]);
}

/** Returns whether one node is `process.<name>`. */
function isProcessProperty(node, name) {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process' &&
    node.name.text === name
  );
}

/**
 * Names one enumerated platform-interface family, or null when the node is outside the list.
 *
 * @param {ts.Node} node Current syntax node.
 * @param {{ names: Set<string>, namespaces: Set<string> }} osBindings Imported node:os bindings.
 * @returns {string|null} Finding text naming the family.
 */
function platformInterfaceFamily(node, osBindings) {
  if (isProcessProperty(node, 'platform')) {
    return 'undeclared process.platform platform interface';
  }
  if (ts.isCallExpression(node) && isProcessProperty(node.expression, 'kill')) {
    return 'undeclared process-group platform interface (process.kill or signal)';
  }
  if (ts.isPropertyAssignment(node)) {
    const name = ts.isIdentifier(node.name)
      ? node.name.text
      : ts.isStringLiteralLike(node.name)
        ? node.name.text
        : null;
    if (name === 'detached' && node.initializer.kind === ts.SyntaxKind.TrueKeyword) {
      return 'undeclared process-group platform interface (detached process group)';
    }
  }
  if (
    ts.isStringLiteralLike(node) &&
    ts.isCallExpression(node.parent) &&
    PLATFORM_PATH_CALLEES.has(calleeName(node.parent) ?? '')
  ) {
    if (node.text.startsWith('/proc') || node.text.startsWith('/sys/fs/cgroup')) {
      return 'undeclared /proc or cgroup platform interface';
    }
  }
  if (LINK_RESOLUTION_CALLEES.has(calleeName(node) ?? '')) {
    return 'undeclared realpath, readlink, or symlink link-resolution platform interface';
  }
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    osBindings.names.has(node.expression.text)
  ) {
    return `undeclared node:os platform interface os.${node.expression.text}`;
  }
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    osBindings.namespaces.has(node.expression.expression.text) &&
    (node.expression.name.text === 'arch' || node.expression.name.text === 'platform')
  ) {
    return `undeclared node:os platform interface os.${node.expression.name.text}`;
  }
  return null;
}

/** Formats one stable file and line finding. */
function finding(path, source, node, message) {
  const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  return `${path}:${line}: ${message}`;
}

/** Returns repository-relative test paths discovered under one root. */
function relativeTestFiles(root) {
  return testFiles(root).map((path) => relative(root, path).split('\\').join('/'));
}

/** Collects file-bound test or suite names whose skip predicates are declared before execution. */
function declaredSkipNames(root) {
  const names = [];
  for (const path of testFiles(root)) {
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    const file = relative(root, path).split('\\').join('/');
    visit(source, (node) => {
      if (!ts.isCallExpression(node) || !ts.isCallExpression(node.expression)) return;
      const declaration = node.expression;
      const member = callMember(declaration);
      if (member !== 'skipIf' && member !== 'runIf') return;
      const condition = declaration.arguments[0];
      const name = node.arguments[0];
      if (
        condition &&
        isDeclaredPreRunCondition(condition) &&
        name &&
        ts.isStringLiteralLike(name)
      ) {
        names.push({ file, name: name.text });
      }
    });
  }
  return names;
}

/** Runs the command-line projection. */
function main(argv) {
  if (argv[0] === '--run') {
    const separator = argv.indexOf('--');
    const command = separator === -1 ? [] : argv.slice(separator + 1);
    const root = process.cwd();
    const result = executeTestSuite({
      allowedSkipDeclarations: declaredSkipNames(root),
      command,
      discoveredTestFiles: relativeTestFiles(root),
    });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    report(result.errors);
    return;
  }
  const root = resolve(argv[0] ?? process.cwd());
  const errors = validateTestGovernance(root);
  if (!argv.length) {
    const accepts = (path) => TEST_FILE.test(path) || NANOCORE_SUPPORT_FILE.test(path);
    for (const file of changedFiles(root, accepts)) errors.push(...setupFindings(file));
    errors.push(...nodeRunnerFindings(root));
  }
  const trend = testFileLineTrend(root);
  // Stdout is the convergence ratchet's one-JSON-object protocol, so the trend line goes to
  // stderr: visible in check:repo and CI logs, never parsed as a count.
  process.stderr.write(
    `test-lines: ${trend.files} NanoCore test files over ${NANOCORE_TEST_MAX_LINES} lines, ${trend.excessLines} excess lines (non-blocking trend)\n`
  );
  report(errors);
  if (errors.length === 0) {
    process.stdout.write(
      `${JSON.stringify({ nanoCoreRawSqlWrites: scanNanoCoreRawSqlWrites(root) }, null, 2)}\n`
    );
  }
}

/** Prints findings and selects the CLI exit status. */
function report(errors) {
  if (errors.length === 0) return;
  for (const error of errors) process.stderr.write(`${error}\n`);
  process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2));
}
