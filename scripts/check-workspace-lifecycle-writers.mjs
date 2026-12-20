import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript6';
import { WorkspaceLifecycleSqlBaseline } from './workspace-lifecycle-sql-baseline.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const ownerPath = 'apps/nanocore/src/storage/workspace-lifecycle.ts';
const initializerPath = 'apps/nanocore/src/workspace-sharing.ts';
const nanoCore = 'apps/nanocore/src/';
const executionJournal = `${nanoCore}runtime/execution-journal.ts`;
const coreJournalRecords = `${nanoCore}runtime/core-journal-records.ts`;
const coreJournalWriter = `${nanoCore}storage/core-journal-native.ts`;
const retirementNative = `${nanoCore}storage/nanohost-retirement-native.ts`;
const storeWorker = `${nanoCore}storage/control-store-worker.ts`;
const storeClient = `${nanoCore}storage/control-store-worker-client.ts`;
const transportDispatch = `${nanoCore}runtime/nanohost-session-dispatch.ts`;
const protectedCoreJournalOwners = new Map([
  ['applyCoreIdleDeleteResult', [coreJournalWriter, storeWorker]],
  ['settleCoreIdleDeleteReceipt', [coreJournalRecords, coreJournalWriter, retirementNative]],
  ['writeCoreIdleDeleteConsumption', [executionJournal, coreJournalRecords]],
  ['admitRetirementInspectionInDb', [retirementNative, storeWorker]],
  ['receiveRetirementInspectionInDb', [retirementNative, storeWorker]],
  ['writeRetirementInspectionStep', [executionJournal, coreJournalWriter, retirementNative]],
  ['settleRetirementInspectionResult', [executionJournal, coreJournalWriter, retirementNative]],
  ['applyOriginalWorkspaceStop', [executionJournal, coreJournalWriter]],
  ['retainOriginalNanoHostStopInWorkspace', [coreJournalWriter, storeWorker]],
  ['settleSealedInspectionInWorkspace', [coreJournalWriter, storeWorker]],
  ['retainOriginalNanoHostStop', [storeClient, `${nanoCore}runtime/nanohost-create-settlement.ts`]],
  [
    'settleOriginalNanoHostInspection',
    [storeClient, `${nanoCore}runtime/nanohost-create-settlement.ts`],
  ],
  [
    'receiveEffectResult',
    [transportDispatch, `${nanoCore}storage/nanohost-transport-owner.ts`, storeClient],
  ],
]);
const columns = /\b(?:lifecycle_state|active_db_generation|delete_after)\b/i;
const unknown = Symbol('nonconstant SQL');
const compilerOptions = {
  module: ts.ModuleKind.NodeNext,
  target: ts.ScriptTarget.ESNext,
  types: [],
  skipLibCheck: true,
};
let previousProgram;
const identifier = /(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|'(?:[^']|'')*'|[\w$]+)/.source;
const separator = /(?:\s|\/\*[\s\S]*?\*\/|--[^\r\n]*(?=\r?\n))/.source;
const writeLead = `UPDATE(?:${separator}+OR${separator}+\\w+)?|INSERT(?:${separator}+OR${separator}+\\w+)?${separator}+INTO|REPLACE${separator}+INTO|DELETE${separator}+FROM`;
const writeSql = new RegExp(
  `\\b(${writeLead})${separator}+(?:(${identifier})${separator}*\\.${separator}*)?(${identifier})`,
  'gi'
);

export function* sqlWrites(statement) {
  for (const [, command, , name] of statement.matchAll(writeSql)) {
    const table = /^["'`[]/.test(name) ? name.slice(1, -1) : name;
    yield [table.toLowerCase(), command.split(/\W/, 1)[0].toUpperCase()];
  }
}

function workspaceWrite(statement) {
  let writer;
  for (const [table, command] of sqlWrites(statement)) {
    if (table === 'workspace_registry') {
      if (writer) return 'multiple';
      writer = command;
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
export function constantValue(node, checker, stack = new Set()) {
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

function callMember(expression) {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression))
    return expression.argumentExpression.text;
  if (ts.isIdentifier(expression) || ts.isStringLiteral(expression)) return expression.text;
}

const workerClientPath = 'apps/nanocore/src/storage/control-store-worker-client.ts';
const workerPath = 'apps/nanocore/src/storage/control-store-worker.ts';

function isRawBatchMethod(declaration) {
  return (
    declaration &&
    ts.isMethodDeclaration(declaration) &&
    ts.isClassDeclaration(declaration.parent) &&
    declaration.parent.name?.text === 'ControlStoreWorkerClient' &&
    ['write', 'writeFrozen'].includes(declaration.name.getText()) &&
    relative(root, declaration.getSourceFile().fileName) === workerClientPath
  );
}

/** Tracks raw SQL API references, wire envelopes, and the worker's final batch dispatch. */
function isRawBatchUse(node, checker) {
  const refersToRawMethod = (receiver, name) => {
    if (name !== 'write' && name !== 'writeFrozen') return false;
    return Boolean(
      checker
        .getPropertyOfType(checker.getTypeAtLocation(unwrap(receiver)), name)
        ?.declarations?.some(isRawBatchMethod)
    );
  };
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    return refersToRawMethod(node.expression, callMember(node));
  }
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    const declaration = node.parent.parent;
    return (
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      refersToRawMethod(declaration.initializer, callMember(node.propertyName ?? node.name))
    );
  }
  if (ts.isCallExpression(node)) {
    const method = callMember(unwrap(node.expression));
    if (method === 'postMessage')
      return relative(root, node.getSourceFile().fileName) === workerClientPath;
    if (method === 'apply') {
      const declaration = checker.getResolvedSignature(node)?.declaration;
      return isWorkerBatchExecutor(declaration);
    }
  }
  if (ts.isObjectLiteralExpression(node)) {
    const operation = node.properties.find(
      (field) => ts.isPropertyAssignment(field) && callMember(field.name) === 'operation'
    );
    return (
      operation &&
      constantValue(operation.initializer, checker) === 'write' &&
      Boolean(checker.getPropertyOfType(checker.getTypeAtLocation(node), 'statements'))
    );
  }
  return false;
}

/** Counts SQL inputs by their API declaration. Statement.run/get/all only bind values to SQL
 * already counted at prepare; the same methods on a database accept new SQL. */
function sqlInput(call, checker) {
  const callee = checker.getTypeAtLocation(call.expression);
  let signatures = callee.getCallSignatures();
  // An optional call can have a nullable callee type and still resolve to a SQLite declaration.
  if (!signatures.length && checker.getNonNullableType(callee).getCallSignatures().length) {
    const resolved = checker.getResolvedSignature(call);
    if (resolved) signatures = [resolved];
  }
  for (const { declaration } of signatures) {
    const file = declaration?.getSourceFile().fileName ?? '';
    const name = declaration?.name?.getText();
    if (file.includes('/better-sqlite3/') && (name === 'prepare' || name === 'exec'))
      return { argument: call.arguments[0] };
    if (
      file.endsWith('/drizzle-orm/sqlite-core/db.d.ts') &&
      ['run', 'get', 'all', 'values', 'execute', 'batch'].includes(name)
    )
      return { argument: call.arguments[0] };
    if (isRawBatchMethod(declaration) || isWorkerBatchExecutor(declaration))
      return { argument: call.arguments[1], batch: true };
  }
}

function isWorkerBatchExecutor(declaration) {
  return (
    declaration &&
    ts.isFunctionDeclaration(declaration) &&
    declaration.name?.text === 'apply' &&
    relative(root, declaration.getSourceFile().fileName) === workerPath
  );
}

/** Collects every SQL argument in a statically described Control Store transition. */
function batchSqlArguments(node, result) {
  node = unwrap(node);
  if (!node) return false;
  if (ts.isConditionalExpression(node)) {
    const yes = batchSqlArguments(node.whenTrue, result);
    const no = batchSqlArguments(node.whenFalse, result);
    return yes && no;
  }
  if (!ts.isArrayLiteralExpression(node)) return false;
  const known = node.elements.map((element) => {
    if (ts.isSpreadElement(element)) return batchSqlArguments(element.expression, result);
    const value = unwrap(element);
    if (!ts.isObjectLiteralExpression(value)) return false;
    const fields = value.properties.filter(
      (field) =>
        (ts.isPropertyAssignment(field) || ts.isShorthandPropertyAssignment(field)) &&
        !ts.isComputedPropertyName(field.name)
    );
    if (fields.length !== value.properties.length) return false;
    const sql = fields.filter((field) => callMember(field.name) === 'sql');
    if (sql.length !== 1) return false;
    const [field] = sql;
    result.push(ts.isPropertyAssignment(field) ? field.initializer : field.name);
    return true;
  });
  return known.every(Boolean);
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

/** Enforces the protected journal writers independently of the Workspace SQL census. */
export function checkProtectedCoreJournalWriters(
  readSource = (path) => readFileSync(path, 'utf8')
) {
  const { program, files } = sourceProgram(readSource);
  const checker = program.getTypeChecker();
  for (const path of files.keys()) {
    const name = relative(root, path);
    const source = program.getSourceFile(path);
    function inspect(node) {
      const here = () =>
        `${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
      const reference = ts.isIdentifier(node)
        ? node.text
        : ts.isElementAccessExpression(node)
          ? constantValue(node.argumentExpression, checker)
          : undefined;
      const allowedOwners = protectedCoreJournalOwners.get(reference);
      if (
        (allowedOwners && !allowedOwners.includes(name)) ||
        reference === 'bindCoreIdleDeleteReceiver' ||
        reference === 'bindCoreNanoHostJournalReceiver'
      )
        throw Error(`Unmapped protected Core journal authority at ${here()}`);
      if (
        ts.isStringLiteralLike(node) &&
        [
          'idle-delete-scope',
          'idle-delete-result',
          'retirement-inspection-scope',
          'retirement-inspection-intent',
          'retirement-inspection-result',
        ].includes(node.text) &&
        ![
          storeClient,
          storeWorker,
          transportDispatch,
          `${nanoCore}storage/core-journal-codecs.ts`,
        ].includes(name)
      )
        throw Error(`Unmapped protected Core journal frame at ${here()}`);
      if (
        ts.isStringLiteralLike(node) &&
        ['retain-original-stop', 'settle-sealed-inspection'].includes(node.text) &&
        ![
          executionJournal,
          coreJournalWriter,
          storeClient,
          storeWorker,
          `${nanoCore}storage/control-store-worker-protocol.ts`,
        ].includes(name)
      )
        throw Error(`Unmapped protected Workspace Stop frame at ${here()}`);
      if (
        ts.isCallExpression(node) &&
        /\.(?:insert|update|delete)\(\s*(?:\w+\.)?(?:controlExecutions|controlExecutionSteps)\b/.test(
          node.getText(source)
        )
      )
        throw Error(`Unmapped execution journal writer at ${here()}`);
      if (
        ts.isStringLiteralLike(node) ||
        ts.isTemplateExpression(node) ||
        (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
      ) {
        const statement = constantValue(node, checker);
        if (typeof statement === 'string') {
          for (const [, command, , table] of statement.matchAll(writeSql)) {
            const tableName = table.replace(/^["'`[]|["'`\]]$/g, '').toLowerCase();
            if (tableName !== 'control_executions' && tableName !== 'control_execution_steps')
              continue;
            let writer = node.parent;
            while (writer && !ts.isFunctionDeclaration(writer)) writer = writer.parent;
            const operation = command.split(/\W/, 1)[0].toUpperCase();
            if (
              name !== executionJournal ||
              !['writeExecutionJournalIntent', 'settleExecutionJournalStep'].includes(
                writer?.name?.text
              ) ||
              !['INSERT', 'UPDATE'].includes(operation)
            )
              throw Error(`Unmapped execution journal writer at ${here()}`);
          }
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(source);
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
  const closeout = contract.boundaries.U3.write_map;
  const s5Sites = new Map();
  let coverageInsert;
  let initialized = false;
  const sites = [];
  const unresolved = [];
  const rawSites = [];
  const baseline = new WorkspaceLifecycleSqlBaseline(root);
  const calls = [];
  let knownSql = 0;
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
    const checked = new Set();
    function inspectSql(node, statement) {
      if (typeof statement !== 'string') return false;
      for (const [, command, , table] of statement.matchAll(writeSql)) {
        if (table.replace(/^["'`[]|["'`\]]$/g, '').toLowerCase() !== 'worker_retirement_coverage')
          continue;
        let owner = node.parent;
        while (
          owner &&
          !(ts.isFunctionDeclaration(owner) && owner.name?.text === 'applyWorkerRetirementCoverage')
        )
          owner = owner.parent;
        if (
          name !== retirementNative ||
          !owner ||
          !/^INSERT\s+INTO$/i.test(command) ||
          (coverageInsert && coverageInsert !== node)
        )
          throw Error(`Unmapped immutable S5 coverage writer at ${here(node)}`);
        coverageInsert = node;
      }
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
      baseline.definition(node);
      const implementation = ts.isFunctionDeclaration(node)
        ? node.body
        : ts.isVariableDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer)
          ? node.initializer.body
          : undefined;
      if (implementation && node.name && ts.isIdentifier(node.name)) {
        for (const edge of closeout) {
          if (`apps/nanocore/src/${edge.path}` !== name || edge.symbol !== node.name.text) continue;
          if (s5Sites.has(edge.id) || !implementation.getText(source).includes(edge.write))
            throw Error(`S5 write-map edge ${edge.id} disagrees with ${here(node)}`);
          s5Sites.set(edge.id, { id: edge.id, site: here(node) });
        }
      }
      if (isRawBatchUse(node, checker)) {
        const failure = baseline.visit(node, 'raw');
        if (failure) rawSites.push(`${here(node)} (${failure})`);
      }
      if (
        (ts.isStringLiteralLike(node) ||
          ts.isTemplateExpression(node) ||
          (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)) &&
        inspectSql(node, constantValue(node, checker))
      )
        return;
      if (ts.isCallExpression(node)) {
        calls.push({ node, here, inspectSql });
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
  for (const { node, here, inspectSql } of calls) {
    const sql = sqlInput(node, checker);
    if (!sql) continue;
    const args = sql.batch ? [] : [sql.argument];
    let opaque = sql.batch && !batchSqlArguments(sql.argument, args);
    for (const argument of args) {
      const value = constantValue(argument, checker);
      if (typeof value === 'string') inspectSql(unwrap(argument), value);
      else opaque = true;
    }
    if (opaque) {
      const failure = baseline.visit(node, 'opaque');
      if (failure) unresolved.push(`${here(node)} (opaque) [${failure}]`);
    } else knownSql++;
  }
  const errors = baseline.failures();
  if (unresolved.length)
    errors.unshift(
      `Unmapped nonconstant SQL at ${unresolved.length} database sites:\n${unresolved.join('\n')}`
    );
  if (rawSites.length)
    errors.unshift(`Unmapped raw statement-batch caller:\n${rawSites.join('\n')}`);
  if (errors.length) throw Error(errors.join('\n'));
  if (!initialized || central.length !== 1 || mapped?.size !== expected.size)
    throw Error(
      'Expected one Core Instance Manager state writer and the complete Workspace edge table'
    );
  for (const id of expected.keys()) {
    if (!sites.some((site) => site.id === id))
      throw Error(`No production Workspace lifecycle call uses ${id}`);
  }
  if (!coverageInsert || s5Sites.size !== closeout.length)
    throw Error('Missing S5 coverage insert or write-map owner site');
  return { sites, s5Sites: [...s5Sites.values()], knownSql, reviewedSql: baseline.counts() };
}
