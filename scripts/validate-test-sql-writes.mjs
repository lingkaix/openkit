#!/usr/bin/env node
/** Shrink-only ratchet for NanoCore test setup writes to owned SQLite tables. */
import { globSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript6';
import { countSqlWrites, sqlTableDefinitions } from './lib/storage-fitness-oracles.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const baseline = new URL('./test-sql-write-baseline.json', import.meta.url);
const refresh = 'node scripts/validate-test-sql-writes.mjs --refresh-shrink';

const SQL_CALLS = new Set([
  'prepare',
  'exec',
  'run',
  'execute',
  'executeSql',
  // These fixture helpers accept raw SQL text through the first parameter.
  'fixtureSql',
  'nativeSql',
  'mutate',
  'change',
  'fault',
  'query',
  'get',
  'all',
  'iterate',
  'pragma',
  'sql',
]);
const STATEMENT_BINDINGS = new Set(['run', 'get', 'all', 'iterate']);

/** Gets the named method or function of a candidate SQL call. */
function callableName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteralLike(expression.argumentExpression)
  )
    return expression.argumentExpression.text;
  return undefined;
}

/** SQL text in the first argument or a SQL tagged template. */
function sqlInput(node) {
  if (ts.isTaggedTemplateExpression(node) && callableName(node.tag) === 'sql') return node.template;
  if (!ts.isCallExpression(node)) return undefined;
  const callee = ts.skipOuterExpressions(node.expression);
  const method = callableName(callee);
  if (!SQL_CALLS.has(method)) return undefined;
  if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
    const receiver = ts.skipOuterExpressions(callee.expression);
    if (ts.isRegularExpressionLiteral(receiver)) return undefined;
    if (
      STATEMENT_BINDINGS.has(method) &&
      ts.isCallExpression(receiver) &&
      callableName(receiver.expression) === 'prepare'
    )
      return undefined;
  }
  return node.arguments[0];
}

/** Reads cooked literal alternatives and reserves a token boundary at each interpolation. */
function* literalSql(expression) {
  const node = ts.skipOuterExpressions(expression);
  if (ts.isStringLiteralLike(node)) {
    yield node.text;
  } else if (ts.isTemplateExpression(node)) {
    yield [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(
      ' __dynamic_sql__ '
    );
  } else if (ts.isConditionalExpression(node)) {
    yield* literalSql(node.whenTrue);
    yield* literalSql(node.whenFalse);
  }
}

/** Recognizes the label immediately above the statement that makes the SQL call. */
function labeledCorruption(node, source) {
  let statement = node.parent;
  while (statement && !ts.isStatement(statement)) statement = statement.parent;
  if (!statement) return false;
  const comment = ts.getLeadingCommentRanges(source.text, statement.getFullStart())?.at(-1);
  return (
    comment &&
    /^\/\/ RAW-SQL\(corruption\):/u.test(source.text.slice(comment.pos, comment.end)) &&
    /^[\t ]*\r?\n[\t ]*$/u.test(source.text.slice(comment.end, statement.getStart(source)))
  );
}

/** Counts unlabeled writes passed to known SQL calls in the NanoCore test corpus. */
export function countTestSqlWrites(repository) {
  const tables = new Set();
  for (const file of globSync('apps/nanocore/drizzle/**/0000_baseline.sql', { cwd: repository })) {
    for (const { name } of sqlTableDefinitions(readFileSync(join(repository, file), 'utf8')))
      tables.add(name.toLowerCase());
  }
  if (tables.size === 0) throw Error('No NanoCore baseline tables found');
  const files = globSync(['apps/nanocore/**/*.test.ts', 'apps/nanocore/e2e/**/*'], {
    cwd: repository,
    exclude: ['**/node_modules', '**/dist', '**/coverage'],
  }).filter((file) => /\.[cm]?[jt]sx?$/u.test(file) && statSync(join(repository, file)).isFile());
  if (files.length === 0) throw Error('No NanoCore tests found');

  const counts = {};
  for (const file of files.sort()) {
    const text = readFileSync(join(repository, file), 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    if (source.parseDiagnostics.length)
      throw Error(`Cannot parse NanoCore test SQL input: ${file}`);
    let count = 0;
    function visit(node) {
      const input = sqlInput(node);
      if (input) {
        let writes = 0;
        for (const sql of literalSql(input)) {
          if (/\b(?:insert|replace|update|delete|foreign_keys)\b/iu.test(sql))
            writes += countSqlWrites(sql, tables);
        }
        if (writes && !labeledCorruption(node, source)) count += writes;
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    if (count > 0) counts[file.replaceAll('\\', '/')] = count;
  }
  return counts;
}

/** Checks the pinned allowances and applies an explicit shrink request. */
function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--refresh-shrink')) {
    console.error('Usage: node scripts/validate-test-sql-writes.mjs [--refresh-shrink]');
    process.exit(2);
  }

  const allowances = JSON.parse(readFileSync(baseline, 'utf8'));
  if (!allowances || typeof allowances !== 'object' || Array.isArray(allowances))
    throw Error('Invalid NanoCore test SQL write baseline');
  const limits = Object.fromEntries(
    Object.entries(allowances).map(([file, allowance]) => {
      const count = typeof allowance === 'number' ? allowance : allowance?.count;
      if (
        !file.startsWith('apps/nanocore/') ||
        !Number.isSafeInteger(count) ||
        count < 1 ||
        (typeof allowance !== 'number' &&
          (typeof allowance?.reason !== 'string' || !allowance.reason.trim()))
      )
        throw Error('Invalid NanoCore test SQL write baseline');
      return [file, count];
    })
  );

  const counts = countTestSqlWrites(root);
  const growth = Object.entries(counts).filter(([file, count]) => count > (limits[file] ?? 0));
  const lower = Object.keys(limits).filter((file) => (counts[file] ?? 0) < limits[file]);

  for (const [file, count] of growth) {
    console.error(
      `${file}: ${count} unlabeled raw SQL writes exceed the allowance of ${limits[file] ?? 0}`
    );
  }
  if (growth.length > 0) {
    process.exitCode = 1;
  } else if (args.length > 0 && lower.length > 0) {
    for (const file of lower) {
      const count = counts[file];
      if (!count) delete allowances[file];
      else if (typeof allowances[file] === 'number') allowances[file] = count;
      else allowances[file].count = count;
    }
    writeFileSync(baseline, `${JSON.stringify(allowances, null, 2)}\n`);
    console.log(`Lowered test SQL allowances in ${lower.length} files.`);
  }

  if (lower.length > 0 && (args.length === 0 || growth.length > 0)) {
    console.log(`Test SQL allowances fell in ${lower.length} files. Run ${refresh}`);
  }
  if (growth.length === 0) {
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    console.log(`Test SQL writes: PASS (${total} in ${Object.keys(counts).length} files)`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
