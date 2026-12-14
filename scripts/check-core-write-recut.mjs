#!/usr/bin/env node
/**
 * Blocking checks for the Core write path. Each negative example goes through the
 * same parser and rule as production. This checks static boundaries. Worker order,
 * deadlines and durability are covered by the worker and recovery tests.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript6';
import { bindingOrigin, bindSource } from './lib/source-bindings.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const src = join(root, 'apps/nanocore/src');
const client = 'storage/control-store-worker-client.ts';
const c1 = 'storage/core-write-c1-client.ts';
const worker = 'storage/control-store-worker.ts';
const workerHelpers = 'storage/core-write-worker-helpers.ts';
const reconciler = 'storage/core-write-c1-reconciler.ts';
const exchange = 'runtime/nanohost-object-exchange.ts';
const dispatch = 'runtime/nanohost-session-dispatch.ts';
const desired = 'storage/nanohost-desired-objects-native.ts';
const tenure = 'storage/core-write-tenure.ts';
const settlement = 'storage/core-write-final-ack.ts';
const reader = 'storage/core-write-reader-entry.ts';
const protocol = 'storage/control-store-worker-protocol.ts';
const operationTable = 'storage/core-write-operation-table.ts';
const rules = {
  A1: 'Copy input once at entry',
  A2: 'Settle each attempt in one place',
  A3: 'Define permissions for the complete mutation union',
  A4: 'Require a permit for each lifecycle stage',
  A5: 'Open reads only through the reader',
  A6: 'Prove writer exit at the exit event',
  A7: 'Reject separate bodies, caller callbacks and uncopied reader requests',
  A8: 'Build final ACKs only from worker outcomes',
  A9: 'Evaluate the permission table in the worker transaction',
  A10: 'Carry lifecycle permits through execution',
  A11: 'Keep synchronous Native reads off the C1 Main client',
  A12: 'Bind readback exit evidence to the original worker incarnation',
  A13: 'Keep frozen commands and submission callbacks out of public write options',
  B1: 'Apply desired rows and steps through the decision',
  B2: 'Keep SQLite off the exchange and dispatch threads',
};

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['test-support', '__tests__', 'node_modules'].includes(entry.name)) yield* files(path);
    } else if (entry.isFile()) yield path;
  }
}

function walk(node, visit) {
  if (visit(node) !== false)
    ts.forEachChild(node, (child) => {
      walk(child, visit);
    });
}

function inside(node, predicate) {
  for (let p = node.parent; p; p = p.parent) if (predicate(p)) return p;
}

function nameOf(node) {
  if (!node) return '';
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isElementAccessExpression(node)) return nameOf(node.argumentExpression);
  if (ts.isComputedPropertyName(node)) return nameOf(node.expression);
  if (node.name) return nameOf(node.name);
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return nameOf(node.parent);
  return '';
}

const hasModifier = (node, kind) => node.modifiers?.some((item) => item.kind === kind);
const fn = (node) => ts.isFunctionLike(node) && !!node.body;
const inMethod = (node, names) => inside(node, (p) => fn(p) && names.includes(nameOf(p)));
const decisionNames =
  /\b(?:decideDesiredObjectTransition|DesiredObjectDecideOutput|DesiredStepTransition|DesiredAllocationTransition)\b/;
const fields = (node) => new Set(node.properties.map(nameOf));
const isExit = (n) =>
  ts.isCallExpression(n) &&
  ['on', 'once'].includes(nameOf(n.expression)) &&
  n.arguments.length > 0 &&
  ts.isStringLiteralLike(n.arguments[0]) &&
  n.arguments[0].text === 'exit';

const entryCopies = new Set([
  'freezeEntryInput',
  'freezeCoreWriteCommand',
  'freezeExchangeEntry',
  'freezeCallOptions',
  'freezeBarrierInput',
  'freezeEntry',
  'captureEntryInput',
  'freezeReadInput',
]);

function entryCheck(method, checker, callName, fail, rule = 'A1') {
  if (
    hasModifier(method, ts.SyntaxKind.PrivateKeyword) ||
    hasModifier(method, ts.SyntaxKind.ProtectedKeyword) ||
    ts.isConstructorDeclaration(method)
  )
    return;
  const raw = new Map();
  const copied = new Set();
  for (const p of method.parameters) {
    if (!ts.isIdentifier(p.name)) {
      fail(rule, p, 'parameter destructuring runs before the entry copy');
      continue;
    }
    if (rule === 'A7' && p.name.text === 'signal') continue;
    if (
      p.type &&
      (ts.isFunctionTypeNode(p.type) ||
        /^(?:string|number|boolean|AbortSignal|CoreDb|FrozenEntryEnvelope|FrozenCoreWriteCommand)\b/.test(
          p.type.getText()
        ))
    )
      continue;
    // Data-bearing ports accept both named protocol types and inline request
    // records. Runtime ownership handles and live cancellation are not bodies.
    if (
      !p.type ||
      ts.isTypeLiteralNode(p.type) ||
      /(?:Command|Input|Request|Payload|Options|Metadata|Query|Record|Body|Mutation)\b/.test(
        p.type.getText()
      ) ||
      /^(?:raw\w*|caller\w*|input|command|request|options|payload|body|record|query|params|metadata|barrier|mutation|statements|commands|bodies)$/i.test(
        p.name.text
      ) ||
      (/^(?:write|read|open|submitWrite|submitRead)$/.test(nameOf(method)) &&
        !/^(?:CoreWriteLiveControl|AbsoluteMonotonicDeadline)$/.test(p.type.getText()))
    ) {
      raw.set(checker.getSymbolAtLocation(p.name), p);
    }
  }
  if (!raw.size) return;
  const reported = new Set();
  let firstWait;
  walk(method.body, (node) => {
    if (ts.isAwaitExpression(node) && inside(node, fn) === method) firstWait ??= node;
    if (!ts.isIdentifier(node) || ts.isTypeNode(node.parent)) return;
    const p = ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    if (!raw.has(p) || reported.has(p)) return;
    const parent = node.parent;
    // A direct argument to a synchronous private projection is the only raw read.
    const inputField =
      (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
      ts.isShorthandPropertyAssignment(parent);
    const caller = inputField ? parent.parent.parent : parent;
    const copying =
      ts.isCallExpression(caller) &&
      (inputField || caller.arguments.includes(node)) &&
      entryCopies.has(callName(caller));
    const nested = inside(node, fn) !== method;
    const waited = firstWait && firstWait.end < node.end;
    if (copying && !waited && !nested && !copied.has(p)) {
      copied.add(p);
      return;
    }
    if (
      ts.isBinaryExpression(parent) &&
      parent.left === node &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isCallExpression(parent.right) &&
      !waited &&
      !nested &&
      entryCopies.has(callName(parent.right)) &&
      parent.right.arguments.some((a) => ts.isIdentifier(a) && checker.getSymbolAtLocation(a) === p)
    ) {
      if (
        ts.isExpressionStatement(parent.parent) &&
        parent.parent.parent === method.body &&
        parent.right.arguments.length === 1
      )
        raw.delete(p);
      else fail(rule, node, 'the entry copy must cover every path');
      return;
    }
    reported.add(p);
    fail(
      rule,
      node,
      nameOf(method) +
        ' uses caller ' +
        node.text +
        (waited || nested ? ' across a wait or callback' : ' outside the entry copy')
    );
  });
}

// Follow local aliases and alternatives without mistaking a field read (such as
// command.deadline) for transmission of the whole command.
function someValue(node, checker, matches, seen = new Set()) {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  const value = ts.skipOuterExpressions(node);
  const test = (part) => someValue(part, checker, matches, seen);
  if (matches(value)) return true;
  if (ts.isIdentifier(value)) {
    const symbol = ts.isShorthandPropertyAssignment(value.parent)
      ? checker.getShorthandAssignmentValueSymbol(value.parent)
      : checker.getSymbolAtLocation(value);
    const decl = symbol?.valueDeclaration;
    return !!decl && ts.isVariableDeclaration(decl) && test(decl.initializer);
  }
  if (ts.isConditionalExpression(value)) return test(value.whenTrue) || test(value.whenFalse);
  if (
    ts.isBinaryExpression(value) &&
    [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(
      value.operatorToken.kind
    )
  )
    return test(value.left) || test(value.right);
  if (ts.isObjectLiteralExpression(value))
    return value.properties.some((p) => ts.isSpreadAssignment(p) && test(p.expression));
  return false;
}

function separateBody(call, checker) {
  const frozen = (arg) =>
    someValue(
      arg,
      checker,
      (v) =>
        nameOf(v) === 'frozenCommand' ||
        (ts.isCallExpression(v) && nameOf(v.expression) === 'freezeCoreWriteCommand') ||
        (ts.isObjectLiteralExpression(v) && fields(v).has('frozenCommand')) ||
        (ts.isIdentifier(v) &&
          /\bFrozenCoreWriteCommand\b/.test(
            checker.getSymbolAtLocation(v)?.valueDeclaration?.type?.getText() ?? ''
          ))
    );
  const body = (arg) =>
    someValue(
      arg,
      checker,
      (v) =>
        /^(?:body|payload|input|command|request|\w+(?:Body|Payload|Input|Command))$/.test(
          nameOf(v)
        ) ||
        (ts.isObjectLiteralExpression(v) &&
          v.properties.some((p) =>
            ['operation', 'input', 'body', 'payload', 'command'].includes(nameOf(p))
          ))
    );
  return call.arguments.some(
    (arg) => frozen(arg) && call.arguments.some((other) => other !== arg && body(other))
  );
}

const ackField =
  /^(?:ackKind|attempt|commandId|hostIncarnation|operation|originalKey|decisionState|productWritten|auditWritten|stages|observedAtMs)$/;
function checkAck(node, workerSide, checker, callee, fail) {
  const isAck = (expr) => someValue(expr, checker, (v) => /(?:^ack|Ack)$/.test(nameOf(v)));
  if (ts.isObjectLiteralExpression(node)) {
    const keys = fields(node);
    const ack =
      keys.has('ackKind') ||
      (keys.has('decisionState') && (keys.has('productWritten') || keys.has('stages')));
    const patch =
      node.properties.some((p) => ts.isSpreadAssignment(p) && isAck(p.expression)) &&
      [...keys].some((key) => ackField.test(key));
    if (!workerSide && (ack || patch))
      fail('A8', node, 'Main cannot construct or patch a final ACK');
    if (workerSide && ack) {
      walk(node, (part) => {
        if (
          ts.isBinaryExpression(part) &&
          nameOf(part.left) === 'status' &&
          nameOf(part.right) === 'ok'
        )
          fail('A8', part, 'bare reply status does not establish a worker outcome');
      });
    }
  }
  if (workerSide) return;
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ackField.test(nameOf(node.left)) &&
    isAck(node.left.expression)
  )
    fail('A8', node, 'Main cannot overwrite a worker ACK field');
  if (
    ts.isCallExpression(node) &&
    (/^(?:build|create|make)(?:CoreWrite|Command)?FinalAck$/.test(callee(node)) ||
      (callee(node) === 'assign' && isAck(node.arguments[0])))
  )
    fail('A8', node, 'Main cannot synthesize a worker ACK');
}

function contains(node, predicate) {
  let found = false;
  walk(node, (part) => {
    if (found || fn(part)) return false;
    if (predicate(part)) found = true;
  });
  return found;
}

function refuses(statement) {
  return contains(statement, (part) => ts.isThrowStatement(part) || ts.isReturnStatement(part));
}

// A guard for a different operation, or one before the queue drains, cannot
// authorize a maintenance effect. Look only on the path to the effect.
function guardedAtExecution(effect, checker, callee) {
  for (let p = effect; p.parent && !fn(p.parent); p = p.parent) {
    if (!ts.isBlock(p.parent)) continue;
    const statements = p.parent.statements;
    for (let i = statements.indexOf(p) - 1; i >= 0; i--) {
      const previous = statements[i];
      if (
        ts.isIfStatement(previous) &&
        refuses(previous.thenStatement) &&
        contains(
          previous.expression,
          (part) =>
            ts.isPropertyAccessExpression(part) &&
            someValue(
              part.expression,
              checker,
              (value) =>
                ts.isCallExpression(value) &&
                ((nameOf(part) === 'won' && callee(value) === 'tryWorkerDecide') ||
                  (nameOf(part) === 'state' && callee(value) === 'readDecisionWord'))
            )
        )
      )
        return true;
      if (
        ts.isExpressionStatement(previous) &&
        ts.isCallExpression(previous.expression) &&
        /^(?:require|assert|enforce).*Permit$/.test(nameOf(previous.expression.expression))
      )
        return true;
      if (contains(previous, ts.isAwaitExpression)) return false;
    }
  }
  return false;
}

function checkPermit(node, path, checker, callee, fail) {
  if (
    path === c1 &&
    ts.isCallExpression(node) &&
    inMethod(node, ['submitBarrier']) &&
    ['open', 'close', 'checkpoint', 'reclaim'].includes(callee(node))
  ) {
    const seen = new Set();
    const carriesPermit = (arg) =>
      someValue(
        arg,
        checker,
        (value) => {
          if (['entry', 'barrier'].includes(nameOf(value))) return true;
          if (ts.isPropertyAccessExpression(value))
            return ['stagePermit', 'permit', 'decisionCell'].includes(nameOf(value));
          if (ts.isObjectLiteralExpression(value))
            return value.properties.some(
              (p) =>
                (ts.isPropertyAssignment(p) && carriesPermit(p.initializer)) ||
                (ts.isShorthandPropertyAssignment(p) && carriesPermit(p.name))
            );
          if (ts.isCallExpression(value)) return value.arguments.some(carriesPermit);
          return false;
        },
        seen
      );
    if (!node.arguments.some(carriesPermit))
      fail('A10', node, 'lifecycle call drops the barrier decision cell');
  }
  if (path === client && fn(node)) {
    for (const param of node.parameters) {
      const options =
        nameOf(node) === 'request' && /\bCoreWriteCallOptions\b/.test(param.type?.getText() ?? '');
      if (
        !options &&
        !/\bCoreWriteStagePermit\b/.test(param.type?.getText() ?? '') &&
        !['permit', 'stagePermit'].includes(nameOf(param))
      )
        continue;
      const symbol = checker.getSymbolAtLocation(param.name);
      const fromPermit = (arg) =>
        someValue(arg, checker, (value) =>
          contains(value, (part) => {
            if (!ts.isIdentifier(part)) return false;
            if (ts.isShorthandPropertyAssignment(part.parent))
              return checker.getShorthandAssignmentValueSymbol(part.parent) === symbol;
            return (
              checker.getSymbolAtLocation(part) === symbol &&
              (!options || nameOf(part.parent) === 'stagePermit')
            );
          })
        );
      let used = false;
      walk(node.body, (part) => {
        if (used) return false;
        if (
          ts.isCallExpression(part) &&
          /^(?:request|post|send|postChecked|postMessage|submitWrite|tryWorkerDecide|freeze\w*|require\w*Permit)$/.test(
            callee(part)
          )
        )
          used = part.arguments.some(fromPermit);
        if (['decisionCell', 'stagePermit', 'rawStagePermit'].includes(nameOf(part))) {
          if (ts.isPropertyAssignment(part)) used = fromPermit(part.initializer);
          if (ts.isShorthandPropertyAssignment(part)) used = fromPermit(part.name);
        }
      });
      if (!used) fail('A10', param, 'received lifecycle permit never reaches the command');
    }
  }
  if (
    path === workerHelpers &&
    ts.isReturnStatement(node) &&
    nameOf(node.expression) === 'decisionCell' &&
    inMethod(node, ['stageCellFor', 'permitForStage'])
  )
    fail('A10', node, 'generic decision cell substituted for a stage permit');
  if (path === worker && ts.isCallExpression(node) && inMethod(node, ['maintainDatabase'])) {
    const call = callee(node);
    const close =
      call === 'close' &&
      nameOf(node.expression.expression) === 'sqlite' &&
      inside(
        node,
        (p) =>
          ts.isIfStatement(p) &&
          contains(p.expression, (n) => ts.isStringLiteral(n) && n.text === 'close')
      );
    if (
      (close || call === 'checkpoint' || call === 'reclaim') &&
      !guardedAtExecution(node, checker, callee)
    )
      fail('A10', node, `${call} without an execution-time decision after drain`);
  }
}

function checkReadbackExit(node, checker, callee, fail) {
  if (!ts.isCallExpression(node)) return;
  const method = inMethod(node, ['readbackByOriginalKey', 'readback', 'executeProductReadback']);
  if (!method) return;
  const call = callee(node);
  const key = node.arguments[0];
  if (!key) return;
  const byIndex = (expr) =>
    someValue(
      expr,
      checker,
      (v) =>
        /^(?:hostIndex|index|hostId)$/.test(nameOf(v)) ||
        (ts.isCallExpression(v) && callee(v) === 'hostIndexForDatabase')
    );
  const fromCurrentHost = (expr) =>
    someValue(
      expr,
      checker,
      (v) =>
        (ts.isCallExpression(v) && callee(v) === 'getHostIncarnation') ||
        (ts.isPropertyAccessExpression(v) &&
          /incarnation$/i.test(nameOf(v)) &&
          someValue(
            v.expression,
            checker,
            (base) =>
              (ts.isElementAccessExpression(base) && byIndex(base.argumentExpression)) ||
              (ts.isCallExpression(base) && callee(base) === 'get' && byIndex(base.arguments[0]))
          ))
    );
  if (!['isHostExited', 'readExitProof', 'has', 'get'].includes(call)) return;
  if (['has', 'get'].includes(call) && !/exit|terminat/i.test(nameOf(node.expression.expression)))
    return;
  if (!byIndex(key) && !fromCurrentHost(key)) return;
  // An isolation check can still refuse readback while a worker is live.
  const guard = inside(node, ts.isIfStatement);
  if (
    call === 'isHostExited' &&
    guard &&
    contains(guard.expression, (p) => p === node) &&
    contains(
      guard.thenStatement,
      (p) =>
        ts.isReturnStatement(p) &&
        p.expression &&
        ts.isObjectLiteralExpression(p.expression) &&
        p.expression.properties.some(
          (field) => nameOf(field) === 'kind' && nameOf(field.initializer) === 'still-unknown'
        )
    )
  )
    return;
  // An indexed lookup can supply a candidate, never proof by itself.
  if (
    call === 'get' &&
    contains(method.body, (part) => {
      if (
        !ts.isBinaryExpression(part) ||
        ![
          ts.SyntaxKind.EqualsEqualsEqualsToken,
          ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ].includes(part.operatorToken.kind)
      )
        return false;
      const compares = (a, b) =>
        someValue(a, checker, (value) => value === node) &&
        /incarnation$/i.test(nameOf(b)) &&
        !fromCurrentHost(b);
      return compares(part.left, part.right) || compares(part.right, part.left);
    })
  )
    return;
  fail('A12', node, 'host-index membership cannot prove the original writer exited');
}

// Keep the one framed open route. An in-queue barrier used to order work is
// independent of the set of messages accepted from another thread.
function checkBarrier(source, fail) {
  const guard = source.statements.find(
    (part) => fn(part) && nameOf(part) === 'isCoreWriteWireBarrierMessage'
  );
  if (!guard) {
    fail('A4', source, 'missing open barrier validator');
    return;
  }
  let openOnly = false;
  let usesSet = false;
  let allowed;
  const names = new Set();
  walk(source, (part) => {
    if (ts.isVariableDeclaration(part) && nameOf(part) === 'VALID_BARRIER_KINDS') {
      const list = part.initializer?.arguments?.[0];
      if (list && ts.isArrayLiteralExpression(list)) allowed = list.elements;
    }
  });
  walk(guard.body, (part) => {
    if (ts.isPropertyAccessExpression(part)) names.add(part.name.text);
    if (
      ts.isBinaryExpression(part) &&
      nameOf(part.left) === 'barrierKind' &&
      ts.isStringLiteralLike(part.right) &&
      part.right.text === 'open'
    ) {
      const rejectsOthers =
        part.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
        inside(part, ts.isIfStatement)?.thenStatement.getText().includes('return false');
      const acceptsOpen =
        part.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        inside(part, ts.isReturnStatement);
      if (rejectsOthers || acceptsOpen) openOnly = true;
    }
    if (
      ts.isCallExpression(part) &&
      nameOf(part.expression) === 'has' &&
      nameOf(part.expression.expression) === 'VALID_BARRIER_KINDS' &&
      nameOf(part.arguments[0]) === 'barrierKind'
    )
      usesSet = true;
  });
  if (usesSet)
    openOnly =
      allowed?.length === 1 && ts.isStringLiteralLike(allowed[0]) && allowed[0].text === 'open';
  if (!openOnly || !names.has('decisionCell') || !names.has('deadline')) {
    fail('A4', guard, 'the barrier wire accepts only open with a decision cell and deadline');
  }
}

function checkFile(path, text) {
  const { source, checker } = bindSource(path, text);
  const errors = [];
  const fail = (rule, node, detail) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    errors.push({ rule, detail: `${path}:${line} ${detail}` });
  };
  if (path === protocol) checkBarrier(source, fail);
  const alias = bindingOrigin(checker, {
    moduleKind: (name) => name,
    member: (_, name) => name,
    global: (name) => name,
  });
  const callee = (node) => alias(node.expression) ?? nameOf(node.expression);
  const serving = path === exchange || path === dispatch;
  const main = [
    client,
    c1,
    reconciler,
    operationTable,
    settlement,
    reader,
    'storage/core-write-command.ts',
    'runtime/core-journal-owner.ts',
  ].includes(path);
  const sqlRule = serving ? 'B2' : path === c1 ? 'A11' : 'A5';
  const owner = (node) => nameOf(inside(node, ts.isClassDeclaration));
  const inSettlement = (node) =>
    (path === settlement && inMethod(node, ['settleAttemptFromFinalAck'])) ||
    ((path === client || path === c1) && inMethod(node, ['settlePostedAttempt']));
  const writeSide = path === worker || path === 'storage/control-store.ts';
  walk(source, (node) => {
    if (
      path === client &&
      (ts.isPropertySignature(node) || ts.isMethodSignature(node)) &&
      ['frozenCommand', 'beforeSubmit'].includes(nameOf(node)) &&
      inside(node, (p) =>
        ts.isParameter(p)
          ? ['coreJournal', 'vault'].includes(nameOf(p.parent))
          : (ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p)) &&
            nameOf(p) === 'CoreWriteCallOptions'
      )
    )
      fail('A13', node, `public write options still accept ${nameOf(node)}`);
    if (
      path === client &&
      ts.isFunctionTypeNode(node) &&
      inside(node, (p) => ts.isParameter(p) && nameOf(p.parent) === 'vault') &&
      !inside(node, ts.isPropertySignature)
    )
      fail('A13', node, 'vault still accepts a standalone submission callback');
    if (main && ts.isCallExpression(node)) {
      const call = callee(node);
      if (
        [
          'coreJournal',
          'vault',
          'appKernel',
          'request',
          'postChecked',
          'postMessage',
          'submitWrite',
          'write',
          'send',
          'post',
        ].includes(call) &&
        separateBody(node, checker)
      )
        fail('A7', node, 'second body passed separately from the frozen command');
      if (call === 'beforeSubmit') fail('A7', node, 'caller callback after entry');
    }
    if (
      [client, c1, reader].includes(path) &&
      fn(node) &&
      ['readSnapshot', 'readCaptureGate', 'readReceipt'].includes(nameOf(node))
    )
      entryCheck(node, checker, callee, fail, 'A7');
    checkAck(node, path === worker || path === workerHelpers, checker, callee, fail);
    checkPermit(node, path, checker, callee, fail);
    if (path === reconciler || path === c1) checkReadbackExit(node, checker, callee, fail);
    if (
      fn(node) &&
      ((path === client &&
        owner(node) === 'ControlStoreWorkerClient' &&
        (ts.isMethodDeclaration(node) ||
          ts.isPropertyDeclaration(node.parent) ||
          (inMethod(node, ['bindAdmittedNanoHostOwnerV2']) &&
            ts.isPropertyAssignment(node.parent)))) ||
        (path === 'runtime/core-journal-owner.ts' && nameOf(node) === 'publishCoreJournal') ||
        (serving &&
          /^(?:(?:run|admit|withdraw|recover|start|stop)(?:Image|Storage|Sandbox|Transfer)Object|awaitSandboxBridgeOpen|closeSandboxBridge)$/.test(
            nameOf(node)
          )))
    ) {
      entryCheck(node, checker, callee, fail);
    }

    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      const types = [node.type.getText()];
      walk(node.type, (part) => {
        if (!ts.isIdentifier(part)) return;
        const declaration = checker.getSymbolAtLocation(part)?.declarations?.[0];
        if (declaration && ts.isImportSpecifier(declaration) && declaration.propertyName)
          types.push(declaration.propertyName.text);
        if (declaration && ts.isTypeAliasDeclaration(declaration))
          types.push(declaration.type.getText());
      });
      const type = types.join(' ');
      if (/\bObservedIncarnationExitProof\b/.test(type))
        fail('A6', node, 'cast to an observed exit proof');
      if (
        /\b(?:\w*FinalAck|\w*SuccessAck|CoreWriteSubmitResult|CoreWriteSettlementResult)\b|productWritten\??:\s*true/.test(
          type
        )
      ) {
        fail('A2', node, 'do not assert a final ACK or success type');
      }
      if (/\bFrozenCoreWriteCommand\b/.test(type) && path !== 'storage/core-write-command.ts') {
        fail('A1', node, 'only the constructor may mint a frozen command');
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      const keys = fields(node);
      if (
        keys.has('frozenCommand') &&
        (keys.has('payload') || keys.has('body') || keys.has('input'))
      ) {
        fail('A1', node, 'second body beside frozenCommand');
      }
      if (
        node.properties.some(
          (p) => nameOf(p) === 'kind' && nameOf(p.initializer) === 'observed-incarnation-exit'
        ) &&
        !(path === client && inside(node, isExit))
      ) {
        fail('A6', node, 'exit proof constructed without the actual worker exit');
      }
      if (
        ((keys.has('writeDisposition') && keys.has('ok')) ||
          (keys.has('ack') &&
            keys.has('ok') &&
            node.properties.some(
              (p) => nameOf(p) === 'ok' && p.initializer?.kind === ts.SyntaxKind.TrueKeyword
            ))) &&
        !inSettlement(node)
      )
        fail('A2', node, 'submit success outside settlement');
    }
    if (ts.isCallExpression(node) && main) {
      const call = callee(node);
      if (
        (['releasePhysicalHolds', 'releaseAttemptHolds'].includes(call) ||
          (call === 'releaseOutstanding' &&
            /\b(?:entry|pending|attempt)\./.test(node.getText()))) &&
        !inSettlement(node)
      )
        fail('A2', node, 'release posted resources only at settlement');
      if (call === 'release' && !inSettlement(node) && !inside(node, isExit)) {
        const loop = inside(node, ts.isForOfStatement);
        if (
          /\b(?:pending|entry|attempt)\.(?:capacity|workspaceLeases|holds)\b/.test(
            (loop?.expression ?? node.expression).getText()
          )
        ) {
          fail('A2', node, 'posted hold released outside settlement');
        }
      }
    }

    if (path === tenure || path === worker || path === operationTable) {
      if (
        ts.isBinaryExpression(node) &&
        [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(
          node.operatorToken.kind
        ) &&
        /expected\??\.targetId\b/.test(node.right.getText())
      ) {
        fail('A3', node, 'target must come from the operation');
      }
      if (
        ts.isDefaultClause(node) &&
        inMethod(node, [
          'resolveHostAuthorityWriteFamily',
          'permissionForMutation',
          'resolvePermission',
          'resolveCoreWriteMutationKey',
        ])
      ) {
        if (!node.statements.every(ts.isThrowStatement)) fail('A3', node, 'default permission');
      }
      if (
        ts.isPropertyAssignment(node) &&
        ['default', '*'].includes(nameOf(node)) &&
        path === tenure
      )
        fail('A3', node, 'wildcard permission');
    }

    if (path === worker && ts.isIfStatement(node) && inMethod(node, ['readyHead'])) {
      // A private result can arrive first. A predecessor missing from pending
      // can still be travelling on the ordinary port.
      let pendingDependency = false;
      walk(node.expression, (part) => {
        if (
          ts.isCallExpression(part) &&
          ['has', 'some', 'find'].includes(callee(part)) &&
          /pending/i.test(part.expression.getText()) &&
          /crossPortPred|predecessorCommandId/.test(part.getText())
        )
          pendingDependency = true;
      });
      if (pendingDependency)
        fail('A2', node, 'reverse arrival: pending membership cannot prove predecessor completion');
    }
    if (writeSide) {
      if (
        ts.isBinaryExpression(node) &&
        [ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(
          node.operatorToken.kind
        ) &&
        nameOf(node.left) === 'operation' &&
        /^(open|close|checkpoint|migration)$/.test(nameOf(node.right)) &&
        /shutdown/.test(inside(node, ts.isIfStatement)?.expression.getText() ?? '')
      ) {
        fail('A4', node, 'lifecycle operation exempt from the command envelope');
      }
      if (
        ts.isIfStatement(node) &&
        /!\w*(?:[cC]ell|[pP]ermit)/.test(node.expression.getText()) &&
        /return\s*(?:null|undefined)?\s*;/.test(node.thenStatement.getText())
      ) {
        fail('A4', node, 'missing stage permit must refuse the write');
      }
      if (
        ts.isReturnStatement(node) &&
        nameOf(node.expression) === 'decisionCell' &&
        inMethod(node, ['stageCellFor', 'permitForStage'])
      ) {
        fail('A4', node, 'no fallback to a different stage cell');
      }
      if (
        ts.isCallExpression(node) &&
        [
          'applyNativeScopeMigrations',
          'applyServerOwnerJournal',
          'provisionServerOwnerFile',
        ].includes(callee(node))
      ) {
        if (
          !authorizedBefore(
            node,
            /(?:[Mm]igration|[Pp]rovision|[Cc]reate|[Ss]tage)(?:Permit|Cell|Decision)|(?:closeMigrationRevokeWindow|requireStagePermit|tryWorkerDecide)/
          )
        ) {
          fail('A4', node, 'unframed creation or migration');
        }
      }
    }
    if (
      main &&
      ts.isCallExpression(node) &&
      ['postMessage', 'request', 'postChecked'].includes(callee(node))
    ) {
      const command = node.arguments[0];
      if (
        command &&
        ts.isObjectLiteralExpression(command) &&
        command.properties.some(
          (p) =>
            nameOf(p) === 'operation' &&
            ['open', 'close', 'checkpoint', 'migration'].includes(nameOf(p.initializer))
        ) &&
        !node.arguments.some((arg) =>
          /\b(?:permit|stagePermit|stagePlan|frozenCommand)\b/.test(arg.getText())
        )
      ) {
        fail('A4', node, 'bare lifecycle request');
      }
    }

    if (main || serving) {
      // The deliberate lock in the test controller exercises a real busy database.
      const testLock = path === reconciler && owner(node) === 'CoreWriteC1TestSeamController';
      if (!testLock && (ts.isCallExpression(node) || ts.isNewExpression(node))) {
        const call = callee(node);
        const base = node.expression.expression;
        const receiver = base?.getText() ?? '';
        const receiverName = alias(base) ?? receiver;
        if (
          [
            'better-sqlite3',
            'Database',
            'DatabaseSync',
            'drizzle',
            'readNanoHostDesiredSet',
            'readNanoHostDesiredObject',
            'readNanoHostObjectBlob',
            'openCoreDb',
            'openCoreDbReadOnly',
            'openAdmittedWorkspaceReadDb',
            'openWorkspaceDbReadOnly',
            'executeProductReadback',
          ].includes(call) ||
          (path === c1 &&
            [
              'readAdmittedNanoHost',
              'readNanoHost',
              'prepareNanoHostRuntimeTargetTransition',
            ].includes(call)) ||
          (['exec', 'prepare', 'pragma', 'transaction'].includes(call) &&
            /(?:^|\.)(?:\w*[dD]b|sqlite|database)\b/.test(receiverName)) ||
          (call === 'read' && /(?:\bowner|\.owner|\b[nN]ativeOwner)\b/.test(receiverName))
        ) {
          fail(sqlRule, node, `synchronous database access through ${call}`);
        }
        if (
          main &&
          ts.isNewExpression(node) &&
          /read-worker/.test(node.getText()) &&
          path !== reader &&
          !(path === reconciler && owner(node) === 'CoreWriteC1ReadWorkerClient')
        ) {
          fail('A5', node, 'only the reader may create its worker');
        }
        if (
          main &&
          path !== reader &&
          ['readProductReadback', 'readCaptureGate', 'readSnapshot'].includes(call) &&
          /readWorkerClient/.test(receiver) &&
          !inMethod(node, ['readSnapshot', 'readEntry', 'submitRead', 'createCoreWriteReaderEntry'])
        ) {
          fail('A5', node, 'use the single reader entry');
        }
      }
    }
    if (
      writeSide &&
      ts.isStringLiteralLike(node) &&
      node.text === 'capture-gate' &&
      (ts.isCaseClause(node.parent) || ts.isBinaryExpression(node.parent))
    ) {
      fail('A5', node, 'capture read on the writer port');
    }

    if (
      ts.isPropertyAssignment(node) ||
      ts.isVariableDeclaration(node) ||
      ts.isParameter(node) ||
      (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
    ) {
      const key = nameOf(node.left ?? node.name);
      const value = node.right ?? node.initializer;
      if (
        value &&
        /^(?:workerRealExitObserved|writerRealEndObserved|writerEnded|exitObserved|terminated)$/.test(
          key
        ) &&
        !inside(node, isExit) &&
        permitsMissingExit(value)
      ) {
        fail('A6', node, 'no exit proof from an absent tracker or a literal');
      }
    }
    if (
      ts.isReturnStatement(node) &&
      node.expression &&
      permitsMissingExit(node.expression) &&
      inMethod(node, ['isHostExited', 'isWriterExited', 'hasObservedExit']) &&
      !inside(node, isExit)
    ) {
      fail('A6', node, 'unknown worker is not an observed exit');
    }
    if (
      ts.isCallExpression(node) &&
      callee(node) === 'resolve' &&
      nameOf(node.expression.expression) === 'exited' &&
      !(path === client && inside(node, isExit))
    ) {
      fail('A6', node, 'only the worker exit event proves termination');
    }

    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      if (
        /\b(?:insert(?:\s+or\s+\w+)?\s+into|update|replace\s+into|delete\s+from)\s+["`[]?host_desired_objects\b/i.test(
          node.getText()
        ) &&
        (path !== desired || !authorizedBefore(node, decisionNames))
      ) {
        fail('B1', node, 'SQL bypasses the desired-object decision');
      }
    }
    if (ts.isCallExpression(node)) {
      const call = callee(node);
      const table = node.arguments[0];
      const desiredWrite =
        ['insert', 'update', 'delete'].includes(call) && alias(table) === 'hostDesiredObjects';
      const stepWrite =
        [
          'settleCoreIdleDeleteReceipt',
          'abandonCoreImageJournal',
          'settleRetirementInspectionResult',
          'applyCoreImageResultInDb',
          'settleInspectionResult',
          'cancelOrSettleCoreSandboxAllocation',
        ].includes(call) ||
        (call === 'settleExecutionJournalStep' &&
          (path === 'storage/host-desired-obligations.ts' ||
            inMethod(node, [
              'applyCoreImageResultInDb',
              'settleCoreIdleDeleteReceipt',
              'abandonCoreImageJournal',
            ])));
      if (desiredWrite || stepWrite) {
        if ((desiredWrite && path !== desired) || !authorizedBefore(node, decisionNames)) {
          fail('B1', node, 'write without a desired-object decision');
        }
      }
    }
    if (
      serving &&
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'lastStatus' &&
      inMethod(node, [
        'waitForObjectStatus',
        'stopSandboxObject',
        'waitForImageObject',
        'runTransferObject',
      ])
    ) {
      fail('B2', node, 'waiters require the committed step result');
    }
  });
  return errors;
}

function permitsMissingExit(value) {
  if (ts.isParenthesizedExpression(value)) return permitsMissingExit(value.expression);
  if (ts.isConditionalExpression(value))
    return permitsMissingExit(value.whenTrue) || permitsMissingExit(value.whenFalse);
  if (
    ts.isBinaryExpression(value) &&
    [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(
      value.operatorToken.kind
    )
  ) {
    return permitsMissingExit(value.right);
  }
  return value.kind === ts.SyntaxKind.TrueKeyword;
}

// A permit or decision must be passed in or obtained on the path to this write.
// A call in an unrelated sibling branch does not dominate the write.
function authorizedBefore(node, pattern) {
  for (let p = node; p.parent; p = p.parent) {
    const parent = p.parent;
    if (fn(parent) && parent.parameters.some((arg) => pattern.test(arg.type?.getText() ?? '')))
      return true;
    if (ts.isBlock(parent)) {
      for (const statement of parent.statements) {
        if (statement === p) break;
        if (!ts.isVariableStatement(statement) && !ts.isExpressionStatement(statement)) continue;
        let found = false;
        walk(statement, (child) => {
          if (fn(child)) return false;
          if (ts.isCallExpression(child) && pattern.test(nameOf(child.expression))) found = true;
        });
        if (found) return true;
      }
    }
  }
  return false;
}

// Start at the transaction callback, not the import list. Follow calls to
// storage helpers, skipping unused functions and unrelated callback bodies.
function permissionExecutionErrors(source, checker, table) {
  function declaration(expr) {
    const symbol = checker.getSymbolAtLocation(expr);
    if (!symbol) return;
    return (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol)
      .valueDeclaration;
  }
  function implementation(expr) {
    const decl = declaration(expr);
    return decl && ts.isVariableDeclaration(decl) ? decl.initializer : decl;
  }
  function evaluatesPermission(body, visited = new Set()) {
    if (!body || visited.has(body)) return false;
    visited.add(body);
    let checked = false;
    walk(body, (part) => {
      if (checked || fn(part)) return false;
      if (!ts.isCallExpression(part)) return;
      const call = part.expression;
      if (
        nameOf(call) === 'evaluate' &&
        call.expression &&
        someValue(
          call.expression,
          checker,
          (v) =>
            ts.isElementAccessExpression(v) &&
            !ts.isStringLiteralLike(v.argumentExpression) &&
            someValue(v.expression, checker, (base) => declaration(base) === table)
        )
      ) {
        // A discarded predicate result cannot refuse the mutation.
        checked = contains(
          body,
          (branch) =>
            ts.isIfStatement(branch) &&
            refuses(branch.thenStatement) &&
            contains(
              branch.expression,
              (use) =>
                ts.isPropertyAccessExpression(use) &&
                use.name.text === 'ok' &&
                someValue(use.expression, checker, (value) => value === part)
            )
        );
        return;
      }
      if (!ts.isIdentifier(call)) return;
      const helper = implementation(call);
      if (
        helper &&
        fn(helper) &&
        (helper.getSourceFile() === source ||
          helper.getSourceFile().fileName.startsWith(`${join(src, 'storage')}/`))
      )
        checked = evaluatesPermission(helper.body, visited);
    });
    return checked;
  }
  const errors = [];
  let transactions = 0;
  walk(source, (part) => {
    if (!ts.isCallExpression(part) || nameOf(part.expression) !== 'commitWithDecisionWord') return;
    transactions++;
    const callback = part.arguments[1];
    const handler = callback && (fn(callback) ? callback : implementation(callback));
    if (!evaluatesPermission(handler?.body)) {
      const line = source.getLineAndCharacterOfPosition(part.getStart()).line + 1;
      errors.push({
        rule: 'A9',
        detail: `${worker}:${line} transaction does not check the permission table verdict`,
      });
    }
  });
  if (!transactions) errors.push({ rule: 'A9', detail: `${worker} missing deciding transaction` });
  return errors;
}

// Compile the permission definition. A string list compiled against its own keys
// cannot detect a new member of the protocol union.
function permissionErrors(file, sample) {
  const options = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
    module: ts.ModuleKind.NodeNext,
    target: ts.ScriptTarget.ESNext,
    noLib: sample !== undefined,
    noResolve: sample !== undefined,
  };
  const host = ts.createCompilerHost(options);
  if (sample !== undefined) {
    host.getSourceFile = (name) =>
      name === file ? ts.createSourceFile(name, sample, options.target, true) : undefined;
  }
  const contract = sample === undefined ? join(src, operationTable) : file;
  const execution = sample === undefined ? join(src, worker) : file;
  const program = ts.createProgram([...new Set([file, contract, execution])], options, host);
  const source = program.getSourceFile(file);
  if (!source) throw new Error(`Missing permission definition: ${file}`);
  const errors = [];
  const checker = program.getTypeChecker();
  const contractSource = program.getSourceFile(contract);
  const key = contractSource?.statements.find(
    (n) => ts.isTypeAliasDeclaration(n) && nameOf(n) === 'CoreWriteMutationKey'
  );
  const required = key && checker.getTypeFromTypeNode(key.type);
  if (!required?.isUnion() || !required.types.every((t) => t.isStringLiteral())) {
    errors.push({ rule: 'A3', detail: 'CoreWriteMutationKey must be a closed literal union' });
    return errors;
  }
  const mutationKeys = required.types.map((t) => t.value);
  const tables = [];
  for (const module of new Set([source, contractSource])) {
    for (const statement of module.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const decl of statement.declarationList.declarations) {
        if (!decl.initializer || !/\bCoreWritePermissionTable\b/.test(decl.getText())) continue;
        tables.push(decl);
        const listed = new Set();
        walk(decl.initializer, (node) => {
          if (
            ts.isAsExpression(node) &&
            /CoreWritePermissionTable|^any$/.test(node.type.getText())
          ) {
            errors.push({ rule: 'A3', detail: 'an assertion cannot prove permission coverage' });
          }
          if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))
            listed.add(nameOf(node));
        });
        const missing = mutationKeys.filter((k) => !listed.has(k));
        if (missing.length)
          errors.push({
            rule: 'A3',
            detail: `missing explicit permissions: ${missing.join(', ')}`,
          });
      }
    }
    for (const d of program.getSemanticDiagnostics(module)) {
      errors.push({
        rule: 'A3',
        detail:
          relative(src, module.fileName) +
          ' TS' +
          d.code +
          ' ' +
          ts.flattenDiagnosticMessageText(d.messageText, ' '),
      });
    }
  }
  if (tables.length !== 1)
    errors.push({
      rule: 'A3',
      detail: `expected one CoreWritePermissionTable, found ${tables.length}`,
    });
  else if (sample === undefined || file === worker)
    errors.push(...permissionExecutionErrors(program.getSourceFile(execution), checker, tables[0]));
  return errors;
}

// Keep the other D1-W11 gates. The permission definition above replaces the
// duplicate Host registry previously checked by D1-W11-5.
function existingChecks(sources) {
  const findings = [];
  const check = (rule, path, ok, detail) => {
    if (!ok) findings.push({ rule, detail: `${path} ${detail}` });
  };
  const commandModule = 'storage/core-write-command.ts';
  const marker = ['CORE-WRITE', 'DELETE-AT-MERGE'].join('-');
  for (const [path, text] of sources) {
    if (path !== commandModule)
      check('A1', path, !text.includes('MINTED_FROZEN_COMMANDS'), 'private command brand');
    if (
      ![client, worker, reconciler, 'storage/core-write-c2a-read-worker.ts'].includes(path) &&
      (path.startsWith('storage/') || text.includes('control-store-worker'))
    ) {
      check('A1', path, !/\bworker\.postMessage\s*\(/.test(text), 'writer port outside client');
    }
    check(
      'A2',
      path,
      !/after(?:WorkerControl|NanoHostTransport|AdmittedNanoHost)Acknowledgement/.test(text),
      'legacy ACK hold'
    );
    check('A2', path, !text.includes(marker), 'temporary marker');
  }
  for (const file of files(join(root, 'scripts'))) {
    if (/\.(?:m?js|ts)$/.test(file))
      check('A2', file, !readFileSync(file, 'utf8').includes(marker), 'temporary marker');
  }
  const get = (path) => sources.get(path);
  check(
    'A1',
    client,
    get(client).match(/\.postMessage\(/g)?.length === 1,
    'expected one writer post site'
  );
  check(
    'A1',
    commandModule,
    !/=>/.test(
      get(commandModule).match(/export interface FrozenCoreWriteCommand[\s\S]*?\n\}/)?.[0] ?? ''
    ),
    'callback in command'
  );
  const word = 'storage/core-write-decision-word.ts';
  for (const stage of [
    'outer-core-sql',
    'vault-tenant-sql',
    'app-candidate-commit',
    'app-final-file-replace',
    'migration',
    'history-publication',
    'policy-state',
    'refusal-audit',
  ]) {
    check('A4', word, get(word).includes(`'${stage}'`), `missing stage ${stage}`);
  }
  check(
    'A4',
    worker,
    get(worker).includes('CORE_WRITE_COMMIT_STAGE_INVENTORY') &&
      !get(worker).includes('owner.writer.write('),
    'use the commit stage inventory'
  );
  const store = 'storage/control-store.ts';
  check('A4', store, get(store).includes('commitWithDecisionWord<'), 'missing decision word');
  const outcomes = 'storage/core-write-outcomes.ts';
  check(
    'A2',
    outcomes,
    get(outcomes).includes('const exhaustive: never = outcome;'),
    'incomplete outcome projection'
  );
  check(
    'A2',
    dispatch,
    get(dispatch).includes('projectOutcomeForRoute('),
    'missing outcome projection'
  );
  const admission = 'auth/nanohost-transport-admission.ts';
  check(
    'A2',
    admission,
    get(admission).includes("projectOutcomeForRoute('transport-admission'"),
    'missing admission projection'
  );
  check(
    'A3',
    tenure,
    !get(tenure).includes('defineHostTenurePredicateRegistry'),
    'replace the string registry with the mutation definition'
  );
  return findings;
}

const permissionSample = (keys) => `
  type Mutation = {kind: 'write'} | {kind: 'heartbeat'};
  type CoreWriteMutationKey = Mutation['kind'];
  type CoreWritePermissionTable = { [K in CoreWriteMutationKey]: 'worker' | 'host' };
  const permissions: CoreWritePermissionTable = { ${keys} };
`;
const executionSample = (body) => `
  type CoreWriteMutationKey = 'write' | 'heartbeat';
  type Request = { kind: CoreWriteMutationKey };
  type Permission = { evaluate(r: Request): {ok: boolean} };
  type CoreWritePermissionTable = { [K in CoreWriteMutationKey]: Permission };
  declare const write: Permission, heartbeat: Permission, request: Request, options: unknown;
  declare const writer: {commitWithDecisionWord(o: unknown, run: (db: unknown) => void): void};
  declare function apply(db: unknown, r: Request): void;
  declare function legacyCheck(r: Request): void;
  declare function refused(): unknown;
  declare function refusal(v: {ok: boolean}): unknown;
  const permissions: CoreWritePermissionTable = { write, heartbeat };
  function enforce(request: Request) {
    const permission = permissions[request.kind];
    const verdict = permission.evaluate(request);
    if (!verdict.ok) throw refusal(verdict);
  }
  writer.commitWithDecisionWord(options, (db) => { ${body} return apply(db, request) });
`;
// The same rule must reject the bad snippet for the intended reason and accept
// the good one. Each fixture is a separate module, so names cannot leak across tests.
const samples = [
  [
    'A1',
    client,
    'class ControlStoreWorkerClient { async write(input: Input) { await wait(); send(input.key) } }',
    'class ControlStoreWorkerClient { async write(input: Input) { const owned = freezeEntry(input); await wait(); send(owned.key) } }',
  ],
  [
    'A1',
    client,
    'class ControlStoreWorkerClient { write(options: Options) { const key = options.key; return freezeEntry(options) } }',
    'class ControlStoreWorkerClient { write(options: Options) { return freezeEntry(options).key } }',
  ],
  [
    'A1',
    client,
    'class ControlStoreWorkerClient { write(input: Input) { const alias = input; return schedule(() => post(alias)) } }',
    'class ControlStoreWorkerClient { write(input: Input) { const alias = freezeEntry(input); return schedule(() => post(alias)) } }',
  ],
  [
    'A1',
    client,
    'class ControlStoreWorkerClient { write(input: Input) { freezeEntry(input); return freezeEntry(input) } }',
    'class ControlStoreWorkerClient { write(input: Input) { const copy = freezeEntry(input); return send(copy, copy.key) } }',
  ],
  [
    'A1',
    client,
    'class ControlStoreWorkerClient { write(body: Input) { return freezeEntryInput({rawCommand: {...body}}) } }',
    'class ControlStoreWorkerClient { write(body: Input) { return freezeEntryInput({rawCommand: body}) } }',
  ],
  [
    'A2',
    client,
    "import type { CoreWriteFinalAck as Ack } from './core-write-final-ack.js'; const success = value as Ack",
    "import type { CoreWriteFinalAck as Ack } from './core-write-final-ack.js'; const success: Ack = verify(value)",
  ],
  [
    'A2',
    client,
    'function submitWrite(ack: unknown) { return ack as CommandFinalAck & { productWritten: true } }',
    'function submitWrite(ack: unknown) { return settleAttempt(ack) }',
  ],
  [
    'A2',
    settlement,
    'function reply(ack) { return {ok:true, ack, writeDisposition:"committed"} }',
    'function settleAttemptFromFinalAck(ack) { return {ok:true, ack, disposition:"product-committed"} }',
  ],
  [
    'A2',
    client,
    'function deadline(entry) { for (const lease of entry.workspaceLeases) lease.release() }',
    'function settlePostedAttempt(entry) { for (const lease of entry.workspaceLeases) lease.release() }',
  ],
  [
    'A2',
    worker,
    'function readyHead(owner) { if (!owner.done.has(crossPortPred) && owner.pending.some(x => x.id === crossPortPred)) return; }',
    'function readyHead(owner) { if (!owner.done.has(crossPortPred)) return; }',
  ],
  [
    'A3',
    tenure,
    permissionSample("write: 'host'"),
    permissionSample("write: 'host', heartbeat: 'worker'"),
  ],
  [
    'A3',
    tenure,
    'function permissionForMutation(m) { switch(m.kind) { default: return "no-host" } }',
    'function permissionForMutation(m) { switch(m.kind) { default: throw new Error() } }',
  ],
  [
    'A4',
    protocol,
    "const VALID_BARRIER_KINDS = new Set(['open','close']); function isCoreWriteWireBarrierMessage(b) {return VALID_BARRIER_KINDS.has(b.barrierKind) && b.decisionCell && b.deadline}",
    "const VALID_BARRIER_KINDS = new Set(['open']); function isCoreWriteWireBarrierMessage(b) {return VALID_BARRIER_KINDS.has(b.barrierKind) && b.decisionCell && b.deadline}",
  ],
  [
    'A4',
    protocol,
    "function isCoreWriteWireBarrierMessage(b) { return b.barrierKind === 'open' }",
    "function isCoreWriteWireBarrierMessage(b) { if (b.barrierKind !== 'open') return false; return b.decisionCell && b.deadline }",
  ],
  [
    'A4',
    client,
    "client.request({operation:'open'})",
    "client.request({operation:'open'}, {stagePlan})",
  ],
  [
    'A4',
    worker,
    'function migrate(){ if(!migrationCell) return null; applyNativeScopeMigrations(db) }',
    'function migrate(){ const migrationCell = requireStagePermit(); applyNativeScopeMigrations(db) }',
  ],
  [
    'A5',
    client,
    "import Db from 'better-sqlite3'; function capture() { return new Db(path) }",
    'function capture() { return reader.readSnapshot(request) }',
  ],
  [
    'A5',
    client,
    'function fallback() { return this.readWorkerClient.readProductReadback(key) }',
    'function readEntry() { return this.readWorkerClient.readProductReadback(key) }',
  ],
  [
    'A6',
    client,
    'function isHostExited(tracker) { if (tracker) return tracker.terminated; return true }',
    'function isHostExited(tracker) { return tracker?.terminated ?? false }',
  ],
  [
    'A6',
    client,
    "worker.on('error', () => { host.terminated = true })",
    "worker.on('exit', () => { host.terminated = true })",
  ],
  [
    'A6',
    client,
    "const proof = {kind:'observed-incarnation-exit', hostIncarnation}",
    "worker.once('exit', () => issue({kind:'observed-incarnation-exit', hostIncarnation}))",
  ],
  [
    'A6',
    reconciler,
    'const workerRealExitObserved = missing ? true : exited',
    'const workerRealExitObserved = !missing && exited',
  ],
  [
    'B1',
    desired,
    'function withdraw() { if (other) decideDesiredObjectTransition(event); orm.update(hostDesiredObjects) }',
    'function withdraw() { const result = decideDesiredObjectTransition(event); orm.update(hostDesiredObjects).set(result.row) }',
  ],
  [
    'B1',
    'storage/host-desired-obligations.ts',
    'function withdraw() { settleExecutionJournalStep(db, request) }',
    'function apply(result: DesiredObjectDecideOutput) { settleExecutionJournalStep(db, result.step) }',
  ],
  [
    'B1',
    'storage/elsewhere.ts',
    "db.prepare('UPDATE host_desired_objects SET want = ?').run(want)",
    "db.prepare('SELECT want FROM host_desired_objects').get()",
  ],
  [
    'B2',
    dispatch,
    'const sql = target.sqlite; sql.prepare(query)',
    'const data = await reader.readSnapshot(query)',
  ],
  [
    'B2',
    exchange,
    "import {readNanoHostDesiredObject as load} from './store.js'; function wake() {load(db,id)}",
    'function wake() { return committed.get(id) }',
  ],
  [
    'B2',
    dispatch,
    'function receive() { return owner.read(sqlite => query(sqlite)) }',
    'function receive() { return reader.readSnapshot(query) }',
  ],
  [
    'A2',
    c1,
    'const deadline = (entry) => { for (const lease of entry.workspaceLeases) lease.release() }',
    'const settlePostedAttempt = (entry) => { for (const lease of entry.workspaceLeases) lease.release() }',
  ],
  [
    'A7',
    client,
    'const opts = ready ? {frozenCommand} : options; this.request({operation:"core-journal", input}, undefined, opts)',
    'const opts = ready ? {deadline} : options; this.request({operation:"core-journal", input}, undefined, opts)',
  ],
  ['A7', client, 'postChecked(frozenCommand, body)', 'postChecked(frozenCommand, signal)'],
  [
    'A7',
    c1,
    'client.reader = {readSnapshot: (request, signal) => executeBoundedSnapshotRead(request, signal)}',
    'client.reader = {readSnapshot: (request, signal) => executeBoundedSnapshotRead(freezeReadInput(request), signal)}',
  ],
  [
    'A7',
    c1,
    'async function readCaptureGate(request: CaptureGateReadRequest) { await wait(); return submitRead(request) }',
    'async function readCaptureGate(request: CaptureGateReadRequest) { const copy = freezeEntry(request); await wait(); return submitRead(copy) }',
  ],
  [
    'A7',
    client,
    'async function vault(options) { const beforeSubmit = options.beforeSubmit; await open(); await beforeSubmit?.() }',
    'async function vault(options) { const copy = freezeEntry(options); await open(); return submit(copy) }',
  ],
  [
    'A8',
    client,
    'const ack: CommandFinalAck = wireAck ?? {decisionState: "COMMITTED", productWritten: reply.status === "ok", auditWritten: false}; settle(ack)',
    'if (wireAck) settle(wireAck); else unknown()',
  ],
  [
    'A8',
    c1,
    'const fromWorker = envelope.ack; settleAttemptFromFinalAck({...fromWorker, productWritten: true})',
    'settleAttemptFromFinalAck(envelope.ack)',
  ],
  [
    'A8',
    settlement,
    'function settleAttemptFromFinalAck(ack) { ack.auditWritten = false; return ack }',
    'function settleAttemptFromFinalAck(ack) { return ack.auditWritten === false }',
  ],
  [
    'A8',
    workerHelpers,
    'function reply(value) { return {decisionState: "COMMITTED", productWritten: value.status === "ok", auditWritten: false} }',
    'function reply(outcome) { return {decisionState: outcome.decisionState, productWritten: outcome.productWritten, auditWritten: outcome.auditWritten} }',
  ],
  [
    'A9',
    worker,
    executionSample('const permission = permissions[request.kind]; legacyCheck(request);'),
    executionSample('enforce(request);'),
  ],
  [
    'A9',
    worker,
    executionSample('permissions[request.kind].evaluate(request);'),
    executionSample('if (!permissions[request.kind].evaluate(request).ok) throw refused();'),
  ],
  [
    'A9',
    worker,
    executionSample(
      'const verdict = permissions[request.kind].evaluate(request); void verdict.ok;'
    ),
    executionSample(
      'const verdict = permissions[request.kind].evaluate(request); if (!verdict.ok) return;'
    ),
  ],
  [
    'A10',
    c1,
    'function submitBarrier(entry) { switch(entry.barrierKind) { case "close": return client.close(entry.databaseKey) } }',
    'function submitBarrier(entry) { switch(entry.barrierKind) { case "close": return client.close(entry.databaseKey, {decisionCell: entry.decisionCell}) } }',
  ],
  [
    'A10',
    c1,
    'function submitBarrier(entry) { return client.open(entry.openInput, {decisionCell: createCommandDecisionCell()}) }',
    'function submitBarrier(entry) { return client.open(entry.openInput, {stagePermit: entry.stagePermit}) }',
  ],
  [
    'A10',
    c1,
    'function submitBarrier(entry) { const decisionCell = createCommandDecisionCell(); return client.checkpoint(entry.databaseKey, {decisionCell}) }',
    'function submitBarrier(entry) { const decisionCell = entry.decisionCell; return client.checkpoint(entry.databaseKey, {decisionCell}) }',
  ],
  [
    'A10',
    client,
    'function request(command, stagePermit: CoreWriteStagePermit) { const cell = stagePermit.decisionCell; log(cell); return post(command, createCommandDecisionCell()) }',
    'function request(command, stagePermit: CoreWriteStagePermit) { return post(command, stagePermit.decisionCell) }',
  ],
  [
    'A10',
    client,
    'function request(command, options: CoreWriteCallOptions) { return post(command, options?.decisionCell ?? createCommandDecisionCell()) }',
    'function request(command, options: CoreWriteCallOptions) { const cell = options?.stagePermit?.decisionCell; return post(command, cell) }',
  ],
  [
    'A10',
    worker,
    'async function maintainDatabase(request) { await drain(); if (request.operation === "close") owner.sqlite.close() }',
    'async function maintainDatabase(request) { await drain(); if (request.operation === "close") { if (!tryWorkerDecide(request.decisionCell).won) return; owner.sqlite.close() } }',
  ],
  [
    'A10',
    worker,
    'async function maintainDatabase(request) { if (!tryWorkerDecide(request.decisionCell).won) return; await drain(); if (other.state) return; owner.writer.checkpoint() }',
    'async function maintainDatabase(request) { await drain(); const decision = tryWorkerDecide(request.decisionCell); if (!decision.won) return; owner.writer.checkpoint() }',
  ],
  [
    'A10',
    workerHelpers,
    'function stageCellFor(ctx, stage) { if (ctx.stagePlan) return requireCell(ctx.stagePlan, stage); return ctx.decisionCell }',
    'function stageCellFor(ctx, stage) { return requireCell(ctx.stagePlan, stage) }',
  ],
  [
    'A11',
    c1,
    'const read = client.readAdmittedNanoHost; read(root, sqlite => prepareClose(sqlite, input))',
    'await client.reader.readSnapshot(request)',
  ],
  [
    'A11',
    c1,
    'function ready() { return nativeDb.prepare(query).get() }',
    'function ready() { return reader.readCaptureGate(request) }',
  ],
  [
    'A12',
    reconciler,
    'function readbackByOriginalKey(input) { const workerRealExitObserved = !live && this.exitedIncarnationsByHost.has(hostIndex); return read({workerRealExitObserved}) }',
    'function readbackByOriginalKey(input) { const workerRealExitObserved = !live && this.exitedIncarnationsByHost.get(hostIndex) === input.hostIncarnation; return read({workerRealExitObserved}) }',
  ],
  [
    'A12',
    reconciler,
    'function readbackByOriginalKey(input) { return hooks.isHostExited(hooks.getHostIncarnation(hostIndex)) }',
    'function readbackByOriginalKey(input) { return hooks.isHostExited(input.originalHostIncarnation) }',
  ],
  [
    'A12',
    reconciler,
    'function readbackByOriginalKey(input) { const isolated = hosts.get(hostIndex); return hooks.isHostExited(isolated.hostIncarnation) }',
    'function readbackByOriginalKey(input) { const writer = attempts.get(input.originalKey); return hooks.isHostExited(writer.hostIncarnation) }',
  ],
  [
    'A12',
    reconciler,
    'function readbackByOriginalKey(input) { const id = exits.get(hostIndex); return id !== undefined }',
    'function readbackByOriginalKey(input) { const id = exits.get(hostIndex); return id === input.originalHostIncarnation }',
  ],
  // DA01: a caller cannot pair a journal body with a different frozen command.
  [
    'A13',
    client,
    'interface CoreWriteCallOptions { readonly frozenCommand?: FrozenCoreWriteCommand }',
    'interface CoreWriteCallOptions { readonly deadline?: Deadline } interface Pending { frozenCommand: FrozenCoreWriteCommand }',
  ],
  // DA21: neither form of the old Vault callback is part of admission.
  [
    'A13',
    client,
    'class Client { vault(options?: CoreWriteCallOptions & { readonly beforeSubmit?: () => void }) {} }',
    'class Client { vault(options?: CoreWriteCallOptions) {} }',
  ],
  [
    'A13',
    client,
    'class Client { vault(options?: (() => void) | CoreWriteCallOptions) {} }',
    'class Client { vault(options?: CoreWriteCallOptions | undefined) {} }',
  ],
];

for (const [rule, file, red, green] of samples) {
  for (const text of [red, green]) {
    const hits = checkFile(file, text);
    if (rule === 'A9') hits.push(...permissionErrors(file, text));
    if (file === tenure && text.includes('type Mutation')) {
      hits.push(...permissionErrors(file, text));
      if (
        text === red &&
        !hits.some((hit) => hit.detail.includes('TS2741') && hit.detail.includes('heartbeat'))
      ) {
        throw new Error('The missing heartbeat permission did not fail compilation');
      }
    }
    if (text === red ? !hits.some((item) => item.rule === rule) : hits.length > 0) {
      throw new Error(`${rule} unexpected fixture result for ${text} ${JSON.stringify(hits)}`);
    }
  }
}
for (const rule of Object.keys(rules)) {
  if (!samples.some(([id]) => id === rule)) throw new Error(`No sample pair for ${rule}`);
}
console.log(
  'red-samples=' +
    samples.length +
    '/' +
    samples.length +
    ' green-samples=' +
    samples.length +
    '/' +
    samples.length
);
if (!process.argv.includes('--samples-only')) {
  const sources = new Map();
  const findings = [];
  for (const file of files(src)) {
    if (!file.endsWith('.ts') || /\.(?:test|d|fixture)\.ts$/.test(file)) continue;
    const path = relative(src, file);
    const text = readFileSync(file, 'utf8');
    sources.set(path, text);
    if (
      path.startsWith('storage/') ||
      [
        exchange,
        dispatch,
        'runtime/core-journal-owner.ts',
        'runtime/core-journal-records.ts',
      ].includes(path) ||
      /host_desired_objects|hostDesiredObjects|FinalAck|SuccessAck|CoreWriteSettlementResult|observed-incarnation-exit|writeDisposition|settleCoreIdleDeleteReceipt|settleRetirementInspectionResult/.test(
        text
      )
    ) {
      findings.push(...checkFile(path, text));
    }
  }
  findings.push(...existingChecks(sources), ...permissionErrors(join(src, tenure)));
  for (const [id, label] of Object.entries(rules)) {
    const hits = findings.filter((item) => item.rule === id);
    console.log(`${(hits.length ? '[FAIL] ' : '[OK] ') + id} ${label} (${hits.length})`);
    for (const hit of hits) console.error(`  ${id} ${hit.detail}`);
  }
  console.log(
    'core-write-recut static check (blocking): ' +
      Object.keys(rules).length +
      ' rules, ' +
      findings.length +
      ' finding(s)'
  );
  if (findings.length) process.exitCode = 1;
}
