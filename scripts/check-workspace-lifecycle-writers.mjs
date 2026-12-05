import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript6';

const root = fileURLToPath(new URL('../', import.meta.url));
const ownerPath = 'apps/nanocore/src/storage/workspace-lifecycle.ts';
const initializerPath = 'apps/nanocore/src/workspace-sharing.ts';
const columns = /\b(?:lifecycle_state|active_db_generation|delete_after)\b/i;
const protectedName = /\bworkspace_registry\b/i;
const unknown = Symbol('nonconstant SQL');
const hole = '\uE000';
const sqlPassThrough = new Map([
  [
    'apps/nanocore/src/storage/workspace-backup.ts:ids',
    'Local Workspace blocker queries pass SQL directly.',
  ],
  [
    'apps/nanocore/src/storage/workspace-backup.ts:coreIds',
    'Local Core blocker queries pass SQL directly.',
  ],
]);
const compilerOptions = {
  module: ts.ModuleKind.NodeNext,
  target: ts.ScriptTarget.ESNext,
  types: [],
  skipLibCheck: true,
};
let previousProgram;
const identifier = /(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|'(?:[^']|'')*'|[\w$\uE000]+)/
  .source;
const separator = /(?:\s|\/\*[\s\S]*?\*\/|--[^\r\n]*(?=\r?\n))/.source;
const writeLead = `UPDATE(?:${separator}+OR${separator}+\\w+)?|INSERT(?:${separator}+OR${separator}+\\w+)?${separator}+INTO|REPLACE${separator}+INTO|DELETE${separator}+FROM`;
const writeSql = new RegExp(
  `\\b(${writeLead})${separator}+(?:(${identifier})${separator}*\\.${separator}*)?(${identifier})`,
  'gi'
);
const unresolvedTarget = new RegExp(`\\b(?:${writeLead})${separator}*${hole}`, 'i');

function workspaceWrite(statement) {
  let writer;
  for (const [, command, , name] of statement.matchAll(writeSql)) {
    const table = /^["'`[]/.test(name) ? name.slice(1, -1) : name;
    if (table.toLowerCase() === 'workspace_registry') {
      if (writer) return 'multiple';
      writer = command.split(/\W/, 1)[0].toUpperCase();
    }
  }
  return writer;
}

function unwrap(node) {
  while (
    node &&
    (ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isTypeAssertionExpression(node))
  )
    node = node.expression;
  return node;
}

/** Builds a typed source cut. The source-reader hook also supplies the compiler's bytes. */
function sourceProgram(readSource) {
  const files = new Map(
    [...sources(join(root, 'apps/nanocore/src'))].map((path) => [path, readSource(path)])
  );
  const host = ts.createCompilerHost(compilerOptions, true);
  const original = host.getSourceFile;
  host.getSourceFile = (path, version, onError, createNew) => {
    const body = files.get(path);
    if (body === undefined) return original(path, version, onError, createNew);
    const previous = previousProgram?.getSourceFile(path);
    return previous?.text === body ? previous : ts.createSourceFile(path, body, version, true);
  };
  previousProgram = ts.createProgram([...files.keys()], compilerOptions, host, previousProgram);
  return { program: previousProgram, files };
}

/** Resolves the lexical binding of a const without treating a parameter or let as constant SQL. */
function constDeclaration(node, checker) {
  if (!ts.isIdentifier(node)) return;
  let symbol = ts.isShorthandPropertyAssignment(node.parent)
    ? checker.getShorthandAssignmentValueSymbol(node.parent)
    : checker.getSymbolAtLocation(node);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const declaration = symbol?.valueDeclaration;
  if (
    declaration &&
    ts.isVariableDeclaration(declaration) &&
    ts.isVariableDeclarationList(declaration.parent) &&
    declaration.parent.flags & ts.NodeFlags.Const
  )
    return declaration;
}

/** Folds the TypeScript constant expression without executing application code. */
function constantValue(node, checker, stack = new Set()) {
  node = unwrap(node);
  if (!node || stack.has(node)) return unknown;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  stack.add(node);
  try {
    if (ts.isTemplateExpression(node)) {
      let value = node.head.text;
      for (const { expression, literal } of node.templateSpans) {
        const part = constantValue(expression, checker, stack);
        if (part === unknown) return unknown;
        value += `${part}${literal.text}`;
      }
      return value;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = constantValue(node.left, checker, stack);
      const right = constantValue(node.right, checker, stack);
      if (left === unknown || right === unknown) return unknown;
      return typeof left === 'string' || typeof right === 'string'
        ? `${left}${right}`
        : Number(left) + Number(right);
    }
    return constantValue(constDeclaration(node, checker)?.initializer, checker, stack);
  } finally {
    stack.delete(node);
  }
}

/** Keeps substitutions in their SQL positions and gathers constants from unresolved branches. */
function partialSql(node, checker, fragments, stack = new Set()) {
  node = unwrap(node);
  if (!node || stack.has(node)) return { text: hole, anchored: false };
  const constant = constantValue(node, checker);
  if (constant !== unknown) {
    const text = String(constant);
    return { text, anchored: Boolean(text.trim()) };
  }
  stack.add(node);
  try {
    if (ts.isTemplateExpression(node)) {
      let text = node.head.text;
      let anchored = Boolean(text.trim());
      for (const { expression, literal } of node.templateSpans) {
        const part = partialSql(expression, checker, fragments, stack);
        text += `${part.text}${literal.text}`;
        anchored ||= part.anchored || Boolean(literal.text.trim());
      }
      return { text, anchored };
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = partialSql(node.left, checker, fragments, stack);
      const right = partialSql(node.right, checker, fragments, stack);
      return { text: `${left.text}${right.text}`, anchored: left.anchored || right.anchored };
    }
    if (ts.isConditionalExpression(node)) {
      const yes = partialSql(node.whenTrue, checker, fragments, stack);
      const no = partialSql(node.whenFalse, checker, fragments, stack);
      fragments.push(yes.text, no.text);
      return { text: hole, anchored: yes.anchored && no.anchored };
    }
    const declaration = constDeclaration(node, checker);
    const initializer = declaration?.initializer;
    if (initializer) return partialSql(initializer, checker, fragments, stack);
    const loop = declaration?.parent.parent;
    if (loop && ts.isForOfStatement(loop)) {
      const iterable = unwrap(loop.expression);
      if (
        ts.isArrayLiteralExpression(iterable) &&
        iterable.elements.length &&
        iterable.elements.every((element) => !ts.isSpreadElement(element))
      ) {
        const alternatives = iterable.elements.map((element) =>
          partialSql(element, checker, fragments, stack)
        );
        fragments.push(...alternatives.map((part) => part.text));
        return { text: hole, anchored: alternatives.every((part) => part.anchored) };
      }
    }

    // A function's inputs may name protected authority, but do not prove its output is SQL.
    ts.forEachChild(node, (child) => {
      if (ts.isExpressionNode(child))
        fragments.push(partialSql(child, checker, fragments, stack).text);
    });
    return { text: hole, anchored: false };
  } finally {
    stack.delete(node);
  }
}

function sqlScope(argument, checker) {
  const fragments = [];
  const { text, anchored } = partialSql(argument, checker, fragments);
  fragments.push(text);
  if (
    fragments.some(
      (fragment) =>
        protectedName.test(fragment) ||
        columns.test(fragment) ||
        unresolvedTarget.test(fragment) ||
        [...fragment.matchAll(writeSql)].some(
          ([, , schema, table]) => schema?.includes(hole) || table.includes(hole)
        )
    )
  )
    return 'protected or unresolved write target';
  if (!anchored) return 'opaque';
}

/** Admits only direct SQL forwarding by a named local const whose references are all calls. */
function passThroughCallers(argument, mentions, checker, name) {
  argument = unwrap(argument);
  if (!argument || !ts.isIdentifier(argument)) return;
  const parameter = checker.getSymbolAtLocation(argument)?.valueDeclaration;
  if (!parameter || !ts.isParameter(parameter)) return;
  const forwarder = parameter.parent;
  const declaration = forwarder.parent;
  if (
    !ts.isArrowFunction(forwarder) ||
    !ts.isVariableDeclaration(declaration) ||
    !ts.isIdentifier(declaration.name)
  )
    return;
  const key = `${name}:${declaration.name.text}`;
  if (!sqlPassThrough.has(key)) return;

  const declarationList = declaration.parent;
  const symbol = checker.getSymbolAtLocation(declaration.name);
  if (
    !symbol ||
    !ts.isVariableDeclarationList(declarationList) ||
    !(declarationList.flags & ts.NodeFlags.Const) ||
    ts.isSourceFile(declarationList.parent.parent)
  )
    return [];
  const parameterIndex = forwarder.parameters.indexOf(parameter);
  const callers = [];
  for (const reference of mentions) {
    if (reference === declaration.name) continue;
    const parent = reference.parent;
    const target = ts.isShorthandPropertyAssignment(parent)
      ? checker.getShorthandAssignmentValueSymbol(parent)
      : checker.getSymbolAtLocation(reference);
    if (target !== symbol) continue;
    if (
      !ts.isCallExpression(parent) ||
      parent.expression !== reference ||
      parent.arguments.some(ts.isSpreadElement)
    )
      return [];
    callers.push(parent.arguments[parameterIndex]);
  }
  return callers;
}

function callMember(expression) {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression))
    return expression.argumentExpression.text;
  if (ts.isIdentifier(expression)) return expression.text;
}

/** Uses the database API declaration to distinguish SQL input from ordinary method arguments. */
function sqlInput(call, checker) {
  if (!call.arguments.length) return;
  const expression = unwrap(call.expression);
  const method = callMember(expression);
  if (
    !['exec', 'prepare', 'run', 'get', 'all', 'values', 'execute', 'write', 'writeFrozen'].includes(
      method
    )
  )
    return;
  const declaration = checker.getResolvedSignature(call)?.declaration;
  const file = declaration?.getSourceFile().fileName ?? '';
  const name = declaration?.name?.getText() ?? method;
  if (/[/\\]better-sqlite3[/\\]/.test(file) && ['prepare', 'exec'].includes(name))
    return { argument: call.arguments[0] };
  if (
    /[/\\]drizzle-orm[/\\]sqlite-core[/\\]db\.d\.ts$/.test(file) &&
    ['run', 'get', 'all', 'values', 'execute'].includes(name)
  )
    return { argument: call.arguments[0] };
  if (
    file.endsWith('/storage/control-store-worker-client.ts') &&
    ts.isMethodDeclaration(declaration) &&
    ts.isClassDeclaration(declaration.parent) &&
    declaration.parent.name?.text === 'ControlStoreWorkerClient' &&
    ['write', 'writeFrozen'].includes(name)
  )
    return { argument: call.arguments[1], batch: true };
  if (!declaration && ['prepare', 'exec'].includes(method)) {
    const receiver = expression.expression?.getText();
    const consumer =
      call.parent && ts.isPropertyAccessExpression(call.parent) ? call.parent.name.text : '';
    if (/\b(?:db|sqlite)$/i.test(receiver ?? '') || ['run', 'get', 'all'].includes(consumer))
      return { argument: call.arguments[0] };
  }
}

/** Collects every SQL argument in a statically described Control Store transition. */
function batchSqlArguments(node, checker, result, stack = new Set()) {
  node = unwrap(node);
  if (!node || stack.has(node)) return false;
  stack.add(node);
  try {
    if (ts.isConditionalExpression(node))
      return (
        batchSqlArguments(node.whenTrue, checker, result, stack) &&
        batchSqlArguments(node.whenFalse, checker, result, stack)
      );
    if (!ts.isArrayLiteralExpression(node))
      return batchSqlArguments(
        constDeclaration(node, checker)?.initializer,
        checker,
        result,
        stack
      );
    return node.elements.every((element) => {
      if (ts.isSpreadElement(element))
        return batchSqlArguments(element.expression, checker, result, stack);
      const value = constDeclaration(element, checker)?.initializer ?? element;
      if (!ts.isObjectLiteralExpression(value)) return false;
      const fields = value.properties.filter(
        (field) =>
          (ts.isPropertyAssignment(field) || ts.isShorthandPropertyAssignment(field)) &&
          !ts.isComputedPropertyName(field.name)
      );
      if (fields.length !== value.properties.length) return false;
      const sql = fields.filter(
        (field) =>
          callMember(field.name) === 'sql' ||
          (ts.isStringLiteral(field.name) && field.name.text === 'sql')
      );
      if (sql.length !== 1) return false;
      const [field] = sql;
      result.push(ts.isPropertyAssignment(field) ? field.initializer : field.name);
      return true;
    });
  } finally {
    stack.delete(node);
  }
}

function* sources(directory) {
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, file.name);
    if (file.isDirectory()) {
      if (file.name !== 'test-support') yield* sources(path);
    } else if (
      /\.tsx?$/.test(file.name) &&
      !/\.(?:test|spec|test-support|d)\.tsx?$/.test(file.name)
    ) {
      yield path;
    }
  }
}

/** Maps each production lifecycle command site to its exact Workspace transition. */
export function checkWorkspaceLifecycleWriters(
  contract,
  readSource = (path) => readFileSync(path, 'utf8')
) {
  const expected = new Map(
    contract.transitions
      .filter(({ object }) => object === 'Workspace')
      .map((edge) => [edge.id, edge])
  );
  const central = [];
  let initialized = false;
  const sites = [];
  const unknownSites = new Map();
  const calls = [];
  let mapped;
  const { program, files } = sourceProgram(readSource);
  const checker = program.getTypeChecker();
  for (const path of files.keys()) {
    const name = relative(root, path);
    const source = program.getSourceFile(path);
    const here = (node) => {
      const origin = node.getSourceFile();
      return `${relative(root, origin.fileName)}:${origin.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    };
    const passthroughNames = new Set(
      [...sqlPassThrough.keys()]
        .filter((key) => key.startsWith(`${name}:`))
        .map((key) => key.split(':')[1])
    );
    const mentions = [];
    const checked = new Set();
    function inspectSql(node, statement) {
      if (typeof statement !== 'string') return false;
      const command = workspaceWrite(statement);
      if (!command) return false;
      if (!checked.has(node)) {
        checked.add(node);
        if (command === 'multiple')
          throw Error(`Unmapped Workspace lifecycle SQL writer at ${here(node)}`);
        if (command === 'INSERT' || command === 'REPLACE') {
          if (
            name !== initializerPath ||
            !/VALUES \([^)]*'restoring', NULL/.test(statement) ||
            initialized
          )
            throw Error(`Unmapped Workspace lifecycle initialization at ${here(node)}`);
          initialized = true;
        } else if (command === 'DELETE') {
          throw Error(`Unmapped Workspace lifecycle deletion at ${here(node)}`);
        } else if (columns.test(statement)) {
          if (name === ownerPath && /SET lifecycle_state = \?/.test(statement)) {
            central.push(here(node));
          } else if (
            name === initializerPath &&
            /SET lifecycle_state = 'active', active_db_generation = 1/.test(statement) &&
            /lifecycle_state = 'restoring' AND active_db_generation IS NULL/.test(statement)
          ) {
            sites.push({ id: 'W1', site: here(node) });
          } else {
            throw Error(`Unmapped Workspace lifecycle SQL writer at ${here(node)}`);
          }
        } else {
          const assignments = /\bSET\s+([\s\S]+?)\bWHERE\b/i.exec(statement)?.[1];
          const knownAccessFields =
            /^(?:\s*(?:status|revision|updated_at|owner_user_id)\s*=\s*[^,=]+,?)+$/i;
          if (name !== initializerPath || !assignments || !knownAccessFields.test(assignments))
            throw Error(`Unmapped Workspace registry SQL writer at ${here(node)}`);
        }
      }
      return true;
    }
    function inspect(node) {
      if (ts.isIdentifier(node) && passthroughNames.has(node.text)) mentions.push(node);
      if (
        (ts.isStringLiteralLike(node) ||
          ts.isTemplateExpression(node) ||
          (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)) &&
        inspectSql(node, constantValue(node, checker))
      )
        return;
      if (ts.isCallExpression(node)) {
        calls.push({ node, here, inspectSql, name, mentions });
        const call = node.expression.getText(source);
        if (/^(?:.*\.)?commitWorkspaceLifecycle$/.test(call)) {
          const edge = node.arguments[2];
          if (!edge || !ts.isStringLiteral(edge) || !expected.has(edge.text))
            throw Error(`Unmapped Workspace lifecycle transition at ${here(node)}`);
          sites.push({ id: edge.text, site: here(node) });
        } else if (
          /\.(?:update|insert|delete)\(\s*(?:\w+\.)?workspaceRegistry\s*\)/.test(
            node.getText(source)
          )
        ) {
          throw Error(`Unmapped Workspace lifecycle ORM writer at ${here(node)}`);
        }
      }
      if (
        name === ownerPath &&
        ts.isVariableDeclaration(node) &&
        node.name.getText(source) === 'edges'
      ) {
        const object = node.initializer?.expression;
        if (!object || !ts.isObjectLiteralExpression(object))
          throw Error('Missing Workspace edge table');
        mapped = new Set();
        for (const property of object.properties) {
          const id = property.name?.getText(source);
          const edge = expected.get(id);
          const target = property.initializer;
          if (
            !edge ||
            mapped.has(id) ||
            !target ||
            !ts.isObjectLiteralExpression(target) ||
            !target.properties.some(
              (p) =>
                p.name.getText(source) === 'from' && p.initializer?.text === edge.from.toLowerCase()
            ) ||
            !target.properties.some(
              (p) =>
                p.name.getText(source) === 'to' && p.initializer?.text === edge.to.toLowerCase()
            )
          )
            throw Error(
              `Workspace writer edge ${id} disagrees with the contract at ${here(property)}`
            );
          mapped.add(id);
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(source);
  }
  for (const { node, here, inspectSql, name, mentions } of calls) {
    const sql = sqlInput(node, checker);
    if (!sql) continue;
    const args = sql.batch ? [] : [sql.argument];
    const complete = !sql.batch || batchSqlArguments(sql.argument, checker, args);
    if (!complete) unknownSites.set(here(node), 'opaque SQL batch member');
    for (const argument of args) {
      const value = constantValue(argument, checker);
      if (typeof value === 'string') {
        inspectSql(argument, value);
        continue;
      }
      const scope = sqlScope(argument, checker);
      if (!scope) continue;
      if (scope === 'opaque') {
        const forwarded = passThroughCallers(argument, mentions, checker, name);
        if (forwarded?.length) {
          for (const input of forwarded) {
            const value = constantValue(input, checker);
            if (typeof value === 'string') inspectSql(input, value);
            else {
              const callerScope = sqlScope(input, checker);
              if (callerScope) unknownSites.set(input ? here(input) : here(node), callerScope);
            }
          }
          continue;
        }
        if (forwarded) {
          unknownSites.set(here(node), 'unreachable pass-through callers');
          continue;
        }
      }
      unknownSites.set(here(node), scope);
    }
  }
  if (unknownSites.size) {
    throw Error(
      `Unmapped nonconstant SQL at ${unknownSites.size} database sites:\n${[...unknownSites]
        .map(([site, reason]) => `${site} (${reason})`)
        .join('\n')}`
    );
  }
  if (!initialized || central.length !== 1 || mapped?.size !== expected.size)
    throw Error(
      'Expected one Core Instance Manager state writer and the complete Workspace edge table'
    );
  for (const id of expected.keys()) {
    if (!sites.some((site) => site.id === id))
      throw Error(`No production Workspace lifecycle call uses ${id}`);
  }
  return sites;
}
