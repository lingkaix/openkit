#!/usr/bin/env node
/**
 * Core write ownership. Check module boundaries, literal SQL and direct decision
 * call sites. The worker tests cover transaction order, revocation and replay.
 * No whole-program call graph or inference from method names.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript6';
import { w1EntrySamples } from './check-core-write-recut.entry-samples.mjs';
import { w1StoreSamples } from './check-core-write-recut.store-samples.mjs';
import { bindingOrigin, bindSource } from './lib/source-bindings.mjs';

import { scanMainSyncApis } from './validate-main-sync-apis.mjs';

const root = fileURLToPath(new URL('../apps/nanocore/src/', import.meta.url));
const client = 'storage/control-store-worker-client.ts';
const entry = 'storage/core-write-entry.ts';
const worker = 'storage/control-store-worker.ts';
const reader = 'storage/core-write-c2a-read-worker.ts';
const readerEntry = 'storage/core-write-c2a-read-worker-entry.ts';
const receipt = 'storage/core-write-receipts.ts';
const receiptWrites = 'storage/receipt-table-writes.ts';
const decide = 'storage/desired-object-decide.ts';
const desired = 'storage/nanohost-desired-objects-native.ts';
const main = 'index.ts';
const types = 'storage/core-write-types.ts';

const rules = {
  a: 'Exact owner exports',
  b: 'W1 imports no driver or opener and Main has no authority SQL',
  c: 'Private Core worker protocol and post only at the entry',
  d: 'Authority table SQL only at its owner',
  e: 'Exactly one production call for each decision',
  A1a: 'Check Sync and receipt before tenure; no replay cursor update',
  A1b: 'Only the writer can prove non-commit from connection state',
  A2i: 'Public operation port only',
  A2ii: 'Freeze raw input at entry',
  A2iii: 'No Main SQLite reader injection',
  A2iv: 'One access ticket and a synchronous transaction',
  A2v: 'Non-suppressible abort',
  A3: 'Closed slots, fresh Ready and serialized Sync',
  A4: 'Single close occurrence codec',
  A5: 'Entry-owned commit and reopen notices',
  A6: 'Physical reads only in hold-aware submitRead',
  A7: 'Table-owned receipt address',
  'B-1': 'Apply only the decision',
  'B-2': 'Release proof before Forget',
  'B-3': 'Exact write cardinality',
  'B-4': 'Validated admission only',
  'B-5': 'Independent execution evidence',
};

// Fixed independently of the exports found during the scan.
const ownerExports = new Map([
  [
    client,
    [
      'getControlStoreWorkerClient',
      'shutdownControlStoreWorkerClient',
      'CommunicationOwnerBinding',
      'ControlRecoveryNativeBinding',
      'ControlRecoveryNativeCall',
      'ControlStorePublicationGuard',
      'ControlStoreWorkerError',
      'ControlStoreWorkerShutdownError',
      'CoreWriteCallOptions',
      'CoreWriteSqlOutcome',
      'DatabasePort',
      'NanoHostOwnerBinding',
      'ServerWorkKernel',
      'ServerWorkOwnerBinding',
      'WorkspaceMutationLatePublisher',
      'WORKSPACE_MUTATION_LATE_PUBLISHERS',
      'WorkspaceFreezeAdmission',
      'WorkspaceFrozenAdmission',
      'WorkspaceRecoveryFreezeOrigin',
      'assertExistingAppReadReady',
      'nativeUserDatabasePath',
    ],
  ],
  [
    entry,
    [
      'ControlStorePublicationGuard',
      'CoreWriteCallOptions',
      'CoreWriteDatabaseHold',
      'CoreWriteEntry',
      'CoreWriteEntryOpening',
      'CoreWriteHostIndex',
      'createCoreWriteEntry',
    ],
  ],
  [
    types,
    [
      'ControlInitializationScope',
      'ControlPhysicalForecastFiles',
      'ControlProvenanceInput',
      'ControlSqlResult',
      'ControlSqlRow',
      'ControlSqlStatement',
      'ControlSqlValue',
      'ControlWorkerDomainRefusal',
      'ControlWorkerFailureCode',
      'CoreWriteOpenCommand',
      'CoreWriteOperationDisposition',
      'CoreWriteOperationName',
      'CoreWriteOperationOutcome',
      'CoreWriteSqlOutcome',
      'ServerOwnerDescriptor',
      'UnscopedOpenFile',
    ],
  ],
  [
    receipt,
    [
      'lookupDecidingReceiptInTx',
      'recordDecidingReceiptInTx',
      'acknowledgeDecidingReceiptsInTx',
      'pruneSettledDecidingReceiptsInTx',
      'extractReplayReplyFromReceipt',
      'DEFAULT_CORE_WRITE_RECEIPT_RETENTION_MS',
      'CoreWriteReceiptConflictError',
      'CoreWriteReceiptOwnerKind',
      'CoreWriteReceiptDisposition',
      'CoreWriteReceiptLookupResult',
      'readDecidingReceiptAsEvidence',
      'readDecidingReceiptRow',
      'readReceiptPruneHorizon',
    ],
  ],
  [
    desired,
    [
      'applyNanoHostDesiredObjectsMutation',
      'reconcileNativeHandoffOutboxInTx',
      'readNanoHostDesiredObject',
      'readNanoHostDesiredSet',
      'readNanoHostLastSync',
      'readNanoHostObjectBlob',
      'readHostNativeHandoffOutboxRow',
      'HostDesiredSyncObligationHooks',
      'HostDesiredSyncObserver',
    ],
  ],
  [
    decide,
    [
      'decideDesiredObjectTransition',
      'DesiredAllocationTransition',
      'DesiredAuthoritativeReadyContext',
      'DesiredBoundObligation',
      'DesiredHandoffState',
      'DesiredObjectDecideEvent',
      'DesiredObjectDecideOutput',
      'DesiredObjectDecisionState',
      'DesiredObjectRecordState',
      'DesiredStepOutcome',
      'DesiredStepTransition',
    ],
  ],
]);
const decisions = new Map([
  [receipt, 'lookupDecidingReceiptInTx'],
  [decide, 'decideDesiredObjectTransition'],
]);
const privateModules = new Set([
  'storage/control-store-worker-protocol.ts',
  'storage/control-store-worker-post.ts',
  'storage/core-write-post.ts',
]);
const workerRoots = [
  worker,
  readerEntry,
  'storage/workspace-backup-worker.ts',
  'storage/control-store-pending-plan-worker.ts',
];
// Separate message channels for configuration, TLS, backup, notebook editing and notebook inventory.
const unrelatedPosts = new Set([
  'config/runtime-config-files.ts',
  'native-listener-tls.ts',
  'storage/workspace-backup.ts',
  'knowledge/notebook-agent-editing.ts',
  'knowledge/notebook-agent-editing-worker.ts',
  'knowledge/notebook-inventory.ts',
  'knowledge/notebook-inventory-worker.ts',
]);
const sqlOwners = new Map([
  ['idempotency_requests', [receipt, receiptWrites, 'storage/command-request-records.ts']],
  ['lifecycle_original_commits', [receipt, receiptWrites, 'storage/lifecycle-commit-p03.ts']],
  ['host_desired_objects', [desired]],
  ['host_desired_revisions', [desired]],
  ['host_object_blobs', [desired]],
  ['host_native_handoff_outbox', [desired]],
  ['receipt_prune_horizon', [receipt]],
]);
// SUP-W1-RULEB-SCOPE-1214 rev3. These existing display/replay reads are
// tracked by main-sync-io-1213. Never allow a write or an additional site.
const receiptReaders = new Map([
  ['storage/command-request-records.ts', { table: 'idempotency_requests', limit: 21 }],
  ['storage/lifecycle-commit-p03.ts', { table: 'lifecycle_original_commits', limit: 10 }],
]);
const writeOwners = new Map([
  ['control_execution_steps', ['runtime/execution-journal.ts']],
  ['nanohost_physical_epochs', ['storage/nanohost-epoch-invalidation-native.ts']],
  ['nanohost_transport_tokens', ['auth/nanohost-transport-native.ts']],
  ['nanohost_runtime_targets', ['runtime/nanohost-runtime-target-records.ts']],
]);
// SUP-W1-RULEB-SCOPE-1214 rev3. Direct driver/opener edges for W1.
// The broader read and backup graph is owned by validate-main-sync-apis.
const sqlModules = new Set([...sqlOwners.values(), ...writeOwners.values()].flat());
const w1Owners = new Set([
  ...ownerExports.keys(),
  // Rev3 (19:23Z): SELECT-only receipt readers are Main I/O debt, outside b1.
  ...[...sqlModules].filter((path) => !receiptReaders.has(path)),
  'runtime/nanohost-object-exchange.ts',
  'runtime/nanohost-session-dispatch.ts',
  'storage/nanohost-transport-owner.ts',
  'runtime/worker-storage-bindings.ts',
]);
const legacyOpeners = new Set([
  'storage/db.ts',
  'storage/app-db.ts',
  'storage/control-store-product-records.ts',
  'storage/data-root-backup.ts',
  'storage/layout-report.ts',
  'storage/workspace-backup.ts',
  'storage/workspace-recovery-journal.ts',
]);
const isAuthority = (table) => sqlOwners.has(table) || table.startsWith('host_desired_');
const driver = /^(?:better-sqlite3(?:\/.*)?|node:sqlite|sqlite3)$/;
const production = (path) =>
  !/(?:^|\/)(?:test-support|__tests__|__fixtures__|node_modules)(?:\/|$)|\.(?:test|spec|test-support|fixture|d)\.[cm]?[jt]sx?$/.test(
    path
  );
function* files(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, item.name);
    const path = relative(root, file).split(sep).join('/');
    if (!production(path)) continue;
    if (item.isDirectory()) yield* files(file);
    else if (item.isFile() && /\.[cm]?[jt]sx?$/.test(path))
      yield [path, readFileSync(file, 'utf8')];
  }
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}
function modulePath(path, specifier, files) {
  if (!specifier?.startsWith('.')) return specifier;
  const resolved = posix.join(posix.dirname(path), specifier);
  const base = resolved.replace(/\.[mc]?jsx?$/, '');
  return (
    [resolved, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.cts`, `${base}/index.ts`].find(
      (p) => files.has(p)
    ) ?? `${base}.ts`
  );
}
function namesOf(binding) {
  if (ts.isIdentifier(binding)) return [binding.text];
  return binding.elements.flatMap((item) => (ts.isBindingElement(item) ? namesOf(item.name) : []));
}
function exportsOf(source) {
  const names = new Set();
  for (const stmt of source.statements) {
    if (ts.isExportDeclaration(stmt)) {
      const clause = stmt.exportClause;
      if (!clause) names.add('*');
      else if (ts.isNamespaceExport(clause)) names.add(clause.name.text);
      else for (const item of clause.elements) names.add(item.name.text);
    } else if (ts.isExportAssignment(stmt)) names.add(stmt.isExportEquals ? 'export=' : 'default');
    else if (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (stmt.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) names.add('default');
      else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations)
          for (const name of namesOf(decl.name)) names.add(name);
      } else if (stmt.name) names.add(stmt.name.text);
    }
  }
  return names;
}

function literal(node) {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}
function runtimeList(bindings) {
  return !bindings || !bindings.elements?.length || bindings.elements.some((e) => !e.isTypeOnly);
}
function references(node, origin) {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    return [
      literal(node.moduleSpecifier),
      !clause?.isTypeOnly && (!!clause?.name || runtimeList(clause?.namedBindings)),
    ];
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
    return [literal(node.moduleSpecifier), !node.isTypeOnly && runtimeList(node.exportClause)];
  }
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return [literal(node.moduleReference.expression), !node.isTypeOnly];
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
    return [literal(node.argument.literal), false];
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      origin?.(node.expression) === 'require')
  ) {
    return [literal(node.arguments[0]), true];
  }
}
function reachable(edges, roots) {
  const seen = new Set(roots);
  for (const path of seen) for (const next of edges.get(path) ?? []) seen.add(next);
  return seen;
}

function sqlText(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node))
    return (
      node.head.text +
      node.templateSpans.map((s) => (sqlText(s.expression) ?? ' ? ') + s.literal.text).join('')
    );
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return (sqlText(node.left) ?? ' ? ') + (sqlText(node.right) ?? ' ? ');
  }
}
function checkSql(path, node, report, access) {
  // Drizzle can build a query without a literal SQL statement.
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    /^(?:from|(?:left|inner|right|full|cross)Join|update|insert|delete)$/.test(
      node.expression.name.text
    )
  ) {
    const arg = node.arguments[0];
    const name =
      arg &&
      (ts.isIdentifier(arg)
        ? arg.text
        : ts.isPropertyAccessExpression(arg)
          ? arg.name.text
          : undefined);
    if (name) {
      const table = name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
      if (isAuthority(table))
        access(node, table, /^(?:update|insert|delete)$/.test(node.expression.name.text));
    }
  }

  const parent = node.parent;
  if (
    parent &&
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.PlusToken
  )
    return;
  if (
    !ts.isStringLiteralLike(node) &&
    !ts.isTemplateExpression(node) &&
    !ts.isBinaryExpression(node)
  )
    return;
  const text = sqlText(node);
  if (
    !text ||
    !/\b(?:select|from|join|into|insert|replace|update|delete|alter|drop|create|pragma|references|with)\b/i.test(
      text
    )
  )
    return;
  const words = new Set(text.toLowerCase().match(/[a-z_]\w*/g));
  const writes =
    /\b(?:insert\s+(?:or\s+\w+\s+)?into|replace\s+into|update\s+|delete\s+from|alter\s+table|drop\s+table|create\s+table)\b/i.test(
      text
    );
  for (const table of words) if (isAuthority(table)) access(node, table, writes);
  for (const [table, allowed] of sqlOwners) {
    if (words.has(table) && !allowed.includes(path)) report('d', node, table);
  }
  for (const [table, allowed] of writeOwners) {
    if (
      words.has(table) &&
      !allowed.includes(path) &&
      new RegExp(
        '\\b(?:insert(?:\\s+or\\s+\\w+)?\\s+into|replace\\s+into|delete\\s+from|update(?:\\s+or\\s+\\w+)?)\\s+(?:\\w+\\.)?' +
          table +
          '\\b',
        'i'
      ).test(text.replace(/["\x60[\]]/g, ''))
    )
      report('d', node, table);
  }
}

function propagateExports(exported, reexports) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const { path, target, from, to } of reexports) {
      if (!exported.has(target)) continue;
      if (!exported.has(path)) exported.set(path, new Map());
      for (const [name, owner] of exported.get(target)) {
        if (from && from !== name) continue;
        const dest = to ?? name;
        if (!exported.get(path).has(dest)) {
          exported.get(path).set(dest, owner);
          changed = true;
        }
      }
    }
  }
}

// SUP-W1-RECEIPT-WRITERS-1214. Existing mixed feature modules invoke the
// worker writers in their transaction handlers. No allowance on Main alone.
const mixedWriterLimits = new Map([
  ['artifact-reviews.ts', 1],
  ['runtime/goal-owner.ts', 1],
  ['workspace-materials.ts', 1],
  ['workspace-sharing-operations.ts', 1],
  ['storage/workspace-task-native.ts', 2],
  ['storage/control-store-products.ts', 1],
  ['storage/control-store-admission.ts', 1],
  ['storage/control-store-pending.ts', 1],
  ['storage/control-store-checkpoints.ts', 1],
  ['storage/control-store-server-work-authority.ts', 1],
]);
const writerName = (name) =>
  /^(?:apply\w*InDb|recordControlCommandRequestRecordInDb|recordDurableOriginalCommitInTransaction)$/.test(
    name
  )
    ? name
    : undefined;
function checkWriterCalls(files, edges, reexports, fromMain, fromWorker, add) {
  const names = new Map();
  for (const { target, from } of reexports) {
    if (!writerName(from)) continue;
    if (!names.has(target)) names.set(target, new Map());
    names.get(target).set(from, from);
  }
  propagateExports(names, reexports);
  for (const path of fromMain) {
    const text = files.get(path);
    if (
      !text ||
      (!/InDb|recordDurableOriginalCommitInTransaction/.test(text) &&
        !edges.get(path)?.some((target) => names.has(target)))
    )
      continue;
    const { source, checker } = bindSource(path, text);
    const origin = bindingOrigin(checker, {
      moduleKind: (spec) => modulePath(path, spec, files),
      member: (mod, name) => names.get(mod)?.get(name) ?? writerName(name),
      global: writerName,
    });
    let records = 0;
    walk(source, (node) => {
      if (!ts.isCallExpression(node)) return;
      const name = origin(node.expression);
      if (!writerName(name)) return;
      if (!fromWorker.has(path)) {
        add('b', path, line(source, node), `b3 Main calls ${name}`);
      } else if (
        name.startsWith('record') &&
        !sqlModules.has(path) &&
        ++records > (mixedWriterLimits.get(path) ?? 0)
      ) {
        add('b', path, line(source, node), `b2 mixed writer count exceeded for ${name}`);
      }
    });
  }
}

// Resolve a re-export one module at a time. Test imports, comments and calls of
// unrelated local functions must not supply a missing production call.
function decisionCalls(files, edges, reexports, add) {
  const exported = new Map();
  const calls = new Map();
  for (const [owner, name] of decisions) {
    exported.set(owner, new Map([[name, owner]]));
    calls.set(owner, []);
  }
  propagateExports(exported, reexports);
  for (const [path, text] of files) {
    if (!decisions.has(path) && !edges.get(path).some((p) => exported.has(p))) continue;
    const { source, checker } = bindSource(path, text);
    const local = decisions.get(path);
    if (
      local &&
      !source.statements.some(
        (stmt) =>
          (ts.isFunctionDeclaration(stmt) && stmt.name?.text === local && stmt.body) ||
          (ts.isVariableStatement(stmt) &&
            stmt.declarationList.declarations.some((d) => d.name.text === local && d.initializer))
      )
    )
      add('e', path, 1, `missing decision definition ${local}`);
    const origin = bindingOrigin(checker, {
      moduleKind: (spec) => modulePath(path, spec, files),
      member: (mod, name) =>
        exported.get(mod)?.get(name) ? `decision:${exported.get(mod).get(name)}` : undefined,
      global: (name) => (name === local ? `decision:${path}` : undefined),
    });
    walk(source, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (local && ts.isIdentifier(node.expression) && node.expression.text === local) {
        const declaration = checker.getSymbolAtLocation(node.expression)?.declarations?.[0];
        if (
          !declaration ||
          (ts.isVariableDeclaration(declaration) ? declaration.parent.parent : declaration)
            .parent !== source
        )
          return;
      }
      const target = origin(node.expression);
      if (target?.startsWith('decision:'))
        calls.get(target.slice(9)).push(`${path}:${line(source, node)}`);
    });
  }
  for (const [owner, sites] of calls) {
    if (sites.length !== 1)
      add('e', owner, 1, `${decisions.get(owner)} has ${sites.length} calls ${sites.join(', ')}`);
  }
}

function line(source, node) {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}
const exchange = 'runtime/nanohost-object-exchange.ts';
const transport = 'storage/nanohost-transport-owner.ts';
const admission = 'auth/nanohost-transport-admission.ts';
const operationTable = 'storage/core-write-operation-table.ts';
const entryOwners = new Set([entry, client, exchange, transport, admission]);
const mainEntryModules = new Set([
  ...entryOwners,
  'storage/server-owner-bindings.ts',
  'storage/server-work-product-reads.ts',
  'storage/core-write-ports.ts',
]);
const unrelatedRequests = new Set(['lib/automation-store.ts', 'retrieval-service.ts']);
const exactWriteOwners = new Set([desired, receipt, 'runtime/worker-image-settlements-records.ts']);

function memberName(expr) {
  if (ts.isElementAccessExpression(expr)) return literal(expr.argumentExpression);
  return ts.isIdentifier(expr) ? expr.text : expr.name?.text;
}

function inside(node, predicate) {
  return ts.findAncestor(node.parent, predicate);
}
function withinFunction(node, name) {
  return inside(
    node,
    (n) =>
      (ts.isFunctionLike(n) || ts.isVariableDeclaration(n) || ts.isPropertyAssignment(n)) &&
      n.name?.getText() === name
  );
}

// Register the owners, not individual violations. Check every source, including
// modules newly introduced between an owner and its callers.
function guardedForget(node) {
  const choice = node.initializer;
  if (
    !ts.isConditionalExpression(choice) ||
    choice.whenTrue.text !== 'forget' ||
    choice.whenFalse.getText() !== 'existing.want'
  )
    return false;
  const block = inside(node, ts.isBlock);
  const prior = block
    .getText()
    .slice(0, node.getStart() - block.getStart())
    .replace(/\s+/g, ' ');
  if (withinFunction(node, 'decideCompleteHandoff')) {
    return (
      choice.condition.getText() === 'forgettable' &&
      prior.includes(
        "state.pendingOutbox.some( (row) => row.objectId === existing.objectId && row.handoffId !== event.handoffId && row.state === 'pending' )"
      ) &&
      prior.includes(
        'const forgettable = canDischargeToForget(completedRecord, remainingOtherPending, false);'
      )
    );
  }
  if (
    !withinFunction(node, 'decideApplySync') ||
    !prior.includes("const hasPending = nextHandoff.state === 'pending';") ||
    !prior.includes('handoff: nextHandoff,') ||
    !prior.includes('obligations: nextObligations,')
  )
    return false;
  const branch = block.parent;
  if (!ts.isIfStatement(branch) || branch.thenStatement !== block) return false;
  const phase = branch.expression.getText();
  if (phase === "status.phase === 'absent'") {
    return (
      choice.condition.getText() === 'canDischargeToForget(candidate, hasPending, true)' &&
      prior.includes('const verdict = judgeAbsenceProof(existing, status.proof,') &&
      prior.includes('if (!verdict.valid) { recordNonProof(verdict.reason); continue; }')
    );
  }
  return (
    phase === "status.phase === 'succeeded'" &&
    choice.condition.getText() === 'canDischargeToForget(candidate, hasPending, false)' &&
    prior.includes('lastStatus: status,')
  );
}

// T26 has no sent Forget. Only the verified incarnation may enter the same
// closure set, after quiescence and the ordinary duty and handoff check.
function guardedPriorEpochOmission(loop) {
  if (
    !ts.isForOfStatement(loop) ||
    loop.initializer.getText() !== 'const id' ||
    loop.expression.getText() !== 'event.priorEpochStops ?? []' ||
    !ts.isBlock(loop.statement) ||
    !withinFunction(loop, 'decideApplySync')
  )
    return false;
  const statements = loop.statement.statements;
  const rejects = (node, condition) =>
    ts.isIfStatement(node) &&
    !node.elseStatement &&
    ts.isContinueStatement(node.thenStatement) &&
    node.expression.getText().replace(/\s+/g, ' ') === condition;
  return (
    statements.length === 8 &&
    statements[0].getText() === 'const row = workingById.get(id);' &&
    rejects(
      statements[1],
      "!row || row.kind !== 'sandbox' || !row.originEpochId || row.originEpochId === ready.physicalEpoch"
    ) &&
    statements[2].getText() === 'const reported = reportedById.get(id);' &&
    rejects(
      statements[3],
      "reported && reported.phase !== 'queued' && reported.phase !== 'failed' && !(reported.phase === 'unknown' && reported.inspection !== 'release_cleanup_failed')"
    ) &&
    statements[4].getText() === "const withdrawn = { ...row, want: 'absent' as const };" &&
    rejects(
      statements[5],
      "!canDischargeToForget(withdrawn, row.handoff.state === 'pending', true)"
    ) &&
    statements[6].getText().replace(/\s+/g, ' ') ===
      "workingById.set(id, { ...row, want: 'forget', desiredRevision: bumpRevisionOnce(), settledAt: row.settledAt ?? observedAt, });" &&
    statements[7].getText() === 'closableOmittedIds.add(id);'
  );
}

function checkedOmission(node) {
  if (withinFunction(node, 'toStoredRecord'))
    return node.initializer.getText() === 'rec.forgottenAt';
  const fn = withinFunction(node, 'decideApplySync');
  if (
    !fn ||
    node.initializer.getText() !== 'observedAt' ||
    !inside(node, (n) => ts.isForOfStatement(n) && n.expression.getText() === 'closableOmittedIds')
  )
    return false;
  const prefix = fn
    .getText()
    .slice(0, node.getStart() - fn.getStart())
    .replace(/\s+/g, ' ');
  return (
    prefix.includes(
      'const reported = reportedById.get(row.objectId); if (reported !== undefined) {'
    ) &&
    prefix.includes(
      "continue; } const forgetWasSent = row.want === 'forget' && row.meta.forgetSentRevision !== null && row.meta.forgetSentRevision >= row.desiredRevision && row.meta.forgetSentRevision <= inventory.appliedRevision; if (forgetWasSent) { closableOmittedIds.add(row.objectId);"
    ) &&
    prefix.split('closableOmittedIds.add(').length ===
      (fn.body?.statements?.some(
        (statement) => statement.end < node.pos && guardedPriorEpochOmission(statement)
      )
        ? 3
        : 2)
  );
}
// The client accepts data plus live capabilities. A capability is checked by its
// issuer, not structurally copied. The first use of a data parameter must be an
// entry copy, not a property read, deferred capture or unrelated helper.
const liveParameterTypes = new Set([
  'InspectBlockers',
  'AbortSignal',
  'CoreDb',
  'WorkspaceDb',
  'CoreDb | WorkspaceDb',
  'string | WorkspaceDb',
  "Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>",
  'DataRootLock',
  'FileStorageAdmission',
  'FileStorageReservation',
  'WorkspaceFrozenAdmission',
  'WorkspaceMutationLatePublisher',
  'ControlWorkspaceLifecycleCall',
  'NanoHostOwnerReaders',
  'NanoHostServingGate',
  'ServerWorkCoreReaders',
  'ServerWorkOwnerReaders',
  'ControlStorePublicationGuard',
  "ServerOwnerDescriptor['owner']",
]);
const entryCopies = new Set([
  'freezeEntry',
  'freezeCallOptions',
  'freezePlainEntryValue',
  'freezeTransportAdmission',
  'copyPublicInput',
  'copyTurnPublicationInput',
  'snapshotRecovery',
  'freezeBlockers',
]);

function checkEntryInputs(path, fn, report) {
  if (!fn.body) return;
  const name = fn.name?.text ?? fn.parent.name?.text;
  const clientMethod =
    path === client &&
    ts.isClassDeclaration(fn.parent) &&
    fn.parent.name?.text === 'ControlStoreWorkerClient' &&
    fn.name &&
    !ts.isPrivateIdentifier(fn.name);
  const bound = ts.isPropertyAssignment(fn.parent) || ts.isObjectLiteralExpression(fn.parent);
  const exchangeMethod =
    path === exchange &&
    /^(?:exchange|upsertDesiredObject|(?:admit|run|recover|start|stop|open|close)\w+Object)$/.test(
      name
    );
  if (
    !clientMethod &&
    !bound &&
    !exchangeMethod &&
    ![
      'bindAdmittedNanoHostOwnerV2',
      'transitionAdmittedNanoHostRuntimeTarget',
      'admitNativeNanoHostTransportConnection',
      'createTargetPublicationBarrier',
      'pumpNativeHandoffOutbox',
    ].includes(name)
  )
    return;
  if ((clientMethod || bound) && name === 'runOperation' && fn.parameters.length > 3)
    report('A2i', fn, 'internal producer authority exposed');
  for (const p of fn.parameters) {
    if (!ts.isIdentifier(p.name)) {
      if (clientMethod) report('A2ii', p, 'destructuring reads caller data before entry');
      continue;
    }
    const id = p.name.text;
    if (!p.type && id === 'database') continue;
    if (
      !clientMethod &&
      !/^(?:raw[A-Z]\w*|input|params|payload|request|options|body|closeRawInput|publication|closeout)$/.test(
        id
      )
    )
      continue;
    if (
      (path === client &&
        bound &&
        ['openDatabase', 'runProducer', 'closeoutCredit'].includes(name)) ||
      (path === admission && name === 'verify') ||
      (name === 'vault' && id === 'kind') ||
      (['pinWorkspaceCapture', 'finishWorkspaceCapturePin'].includes(name) && id === 'claim')
    )
      continue;
    if (
      p.type &&
      (ts.isFunctionTypeNode(p.type) ||
        ts.isLiteralTypeNode(p.type) ||
        liveParameterTypes.has(p.type.getText()) ||
        ['string', 'number', 'bigint', 'boolean', "'ordinary' | 'capture'"].includes(
          p.type.getText()
        ))
    )
      continue;
    let first,
      delayed = false;
    function visit(n) {
      if (first || ts.isTypeNode(n)) return;

      if (ts.isIdentifier(n) && n.text === id) {
        const parent = n.parent;
        if (parent.name === n && !ts.isShorthandPropertyAssignment(parent)) return;
        if (
          ts.isBinaryExpression(parent) &&
          parent.left === n &&
          [
            ts.SyntaxKind.EqualsToken,
            ts.SyntaxKind.EqualsEqualsEqualsToken,
            ts.SyntaxKind.ExclamationEqualsEqualsToken,
          ].includes(parent.operatorToken.kind)
        )
          return;
        if (ts.isConditionalExpression(parent) && parent.condition === n) return;
        first = n;
        if (inside(n, ts.isFunctionLike) !== fn) delayed = true;
        return;
      }
      ts.forEachChild(n, visit);
      if (!first && ts.isAwaitExpression(n) && inside(n, ts.isFunctionLike) === fn) delayed = true;
    }
    visit(fn.body);
    if (!first) continue;
    const call = first.parent;
    if (!delayed && ts.isCallExpression(call)) {
      const callee = memberName(call.expression);
      // A terminal refusal may inspect and discard its input, but not use it later.
      const refusal =
        ts.isBlock(fn.body) &&
        fn.body.statements.length === 2 &&
        fn.body.statements[0] === call.parent &&
        ts.isThrowStatement(fn.body.statements[1]);
      if (
        (entryCopies.has(callee) && (!ts.isExpressionStatement(call.parent) || refusal)) ||
        (name === 'pauseForDataRootBackup' && callee === 'pauseForDataRootBackup') ||
        (name === 'coreJournalClassified' && callee === 'executeClassified')
      )
        continue;
    }
    report('A2ii', first, `${name}.${id} needs a first-frame copy`);
  }
}

function checkAuthority(path, node, report) {
  if (entryOwners.has(path) && ts.isFunctionLike(node)) checkEntryInputs(path, node, report);
  if (
    ts.isIdentifier(node) &&
    node.text === 'registerScopeLifetime' &&
    path !== 'storage/db.ts' &&
    path !== 'storage/main-read-handles.ts'
  )
    report('A2iii', node, 'only the scope constructor may register a lifetime');
  if (
    path === decide &&
    ts.isVariableDeclaration(node) &&
    node.initializer?.getText().includes("'forget'") &&
    node.name.getText() === 'nextWant' &&
    !guardedForget(node)
  )
    report('B-2', node, 'Forget choice bypasses closed release authority');
  if (
    path === decide &&
    ts.isFunctionDeclaration(node) &&
    node.name?.text === 'canDischargeToForget'
  ) {
    const body = node.body.getText().replace(/\s+/g, ' ');
    if (
      body !==
      "{ if (hasPendingHandoff) return false; if (awaitsAttachedStorageDelete(record)) return false; if (record.obligations.some((o) => o.open)) return false; if (record.allocationState === 'open') return false; if ( record.want === 'run' && (record.kind === 'image' || record.kind === 'storage' || record.kind === 'transfer') && record.lastStatus !== null && record.lastStatus.phase === 'succeeded' ) { return true; } return record.want !== 'run' && (releaseProvedNow || retainedReleaseEvidence(record)); }"
    )
      report(
        'B-2',
        node,
        'Forget gate must require release or normal success and no remaining duty or handoff'
      );
  }
  if (
    path === decide &&
    ts.isPropertyAssignment(node) &&
    node.name.getText() === 'forgottenAt' &&
    !['null', 'existing.forgottenAt'].includes(node.initializer.getText())
  ) {
    if (!checkedOmission(node))
      report('B-2', node, 'closure requires sent and applied Forget followed by omission');
  }
  if (ts.isCallExpression(node)) {
    const expr = node.expression;
    const method = memberName(expr);
    const receiver = expr.expression;
    const object = receiver && memberName(receiver);
    if (path === desired && method === 'add' && object === 'priorEpochStops') {
      const guard = node.parent.parent;
      if (
        !ts.isIfStatement(guard) ||
        guard.thenStatement !== node.parent ||
        node.getText() !== 'priorEpochStops.add(row.objectId)' ||
        guard.expression.getText().replace(/\s+/g, ' ') !==
          "row.kind === 'sandbox' && row.originEpochId !== null && row.originEpochId !== authoritativeReady.physicalEpoch && typeof row.spec.sandboxBindingRef === 'string' && obligationHooks.verifyPhysicalEpochReplacementFence({ deploymentId: authoritativeReady.deploymentId, targetId: row.targetId, originPhysicalEpoch: row.originEpochId, observingPhysicalEpoch: authoritativeReady.physicalEpoch, observingGeneration: authoritativeReady.connectionGeneration, incarnationId: row.objectId, sandboxBindingRef: row.spec.sandboxBindingRef, })"
      )
        report(
          'B-2',
          node,
          'prior Epoch omission requires Native Stop verification for that incarnation'
        );
    }
    if (method === 'set' && object === 'hostSyncCursorByTarget') {
      const guarded = inside(
        node,
        (n) =>
          ts.isIfStatement(n) &&
          n.thenStatement.pos <= node.pos &&
          n.thenStatement.end >= node.end &&
          /!replayState\.exactReplayMatched\b/.test(n.expression.getText())
      );
      if (path !== worker || !guarded) report('A1a', node, 'cursor update outside a new Sync');
    }
    if (path === worker && method === 'commitWithDecisionWord') {
      const body = node.arguments[1];
      if (body && /enforceHostTenureInTxHelper|applyRequest/.test(body.getText())) {
        const calls = new Map();
        let firstLiveCursor;
        walk(body, (n) => {
          if (ts.isIdentifier(n) && n.text === 'hostSyncCursorByTarget') firstLiveCursor ??= n.pos;
          if (ts.isCallExpression(n)) {
            const name = memberName(n.expression);
            if (!calls.has(name)) calls.set(name, n.pos);
          }
        });
        const lookup = calls.get('lookupDecidingReceiptInTx');
        if (
          !(
            calls.get('readNanoHostLastSync') < lookup &&
            (firstLiveCursor === undefined || lookup < firstLiveCursor) &&
            lookup < calls.get('enforceHostTenureInTxHelper') &&
            lookup < calls.get('applyRequest')
          )
        )
          report('A1a', body, 'expected durable Sync coordinate, receipt, tenure, apply in order');
        if (body.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))
          report('A2iv', body, 'async transaction callback');
      }
    }
    if (
      receiver?.kind === ts.SyntaxKind.ThisKeyword &&
      method === 'request' &&
      path !== entry &&
      !unrelatedRequests.has(path)
    )
      report('A2i', node, 'request outside entry');
    if (entryOwners.has(path)) {
      if (method === 'structuredClone' && node.arguments[0]) {
        const arg = node.arguments[0];
        const fn = inside(node, ts.isFunctionLike);
        if (fn?.parameters.some((p) => namesOf(p.name).includes(arg.getText().split(/[.[]/)[0])))
          report('A2ii', node, 'raw parameter clone; use entry freeze');
      }
      if (method === 'addEventListener' && node.arguments[0]?.text === 'abort')
        report('A2v', node, 'suppressible abort');
      if (method === 'pauseForDataRootBackup') {
        const fn = inside(node, ts.isFunctionLike);
        if (fn) {
          let count = 0;
          walk(fn, (n) => {
            if (isCallTo(n, method)) count++;
          });
          if (count > 1) report('A2iv', node, 'multiple holds instead of one access ticket');
        }
      }
    }
    if (object === 'activeConnectionByTarget' && (method === 'delete' || method === 'clear'))
      report('A3', node, 'connection slots retain closed state');
    if (
      method === 'onHealthySync' &&
      (path !== exchange || !withinFunction(node, 'exchangeSerialized'))
    )
      report('A3', node, 'renewal outside serialized Sync');
    if (
      method === 'exchangeSerialized' &&
      (path !== exchange ||
        !inside(
          node,
          (n) =>
            ts.isTryStatement(n) &&
            n.finallyBlock?.getText().includes('inFlightExchangeByConnection.delete')
        ))
    )
      report('A3', node, 'unserialized exchange');
    if (
      method === 'emitSharedCommitNotice' &&
      (path !== entry ||
        !(withinFunction(node, 'receive') || withinFunction(node, 'reattachHostAndReopen')))
    )
      report('A5', node, 'only ACK or reopen can publish');
    if (
      object === 'readWorkerClient' &&
      ['readSnapshot', 'readCaptureGate', 'readProductReadback'].includes(method)
    ) {
      const fn = withinFunction(node, 'submitRead');
      if (
        path !== entry ||
        !fn ||
        !fn
          .getText()
          .slice(0, node.getStart() - fn.getStart())
          .includes('waitForDatabaseHoldReleased(')
      )
        report('A6', node, 'physical reader bypasses hold-aware submitRead');
    }
    if (
      method === 'decideDesiredObjectTransitionCore' &&
      (path !== decide ||
        !withinFunction(node, 'decideDesiredObjectTransition') ||
        !isCallTo(node.parent, 'finalizeDecisionOutput') ||
        node.parent.arguments[2] !== node)
    )
      report('B-1', node, 'raw transition may feed only the single finalized decision');
    if (method === 'applyDesiredObjectDecisionInTx') {
      const args = node.arguments;
      if (
        path !== desired ||
        !(
          (args.length === 1 && args[0].getText() === 'decision') ||
          (args.length === 2 &&
            withinFunction(node, 'runDesiredTransaction') &&
            args[0].getText() === 'sqlite' &&
            args[1].getText() === 'decision' &&
            inside(node, ts.isBlock)
              ?.getText()
              .includes('const decision = decideDesiredObjectTransition(state, event);'))
        )
      )
        report('B-1', node, 'unauthorized decision apply or extra patch');
    }
    if (
      exactWriteOwners.has(path) &&
      ['insert', 'update', 'delete', 'run', 'exec'].includes(method)
    ) {
      if (
        (method === 'run' || method === 'exec' || /^(db|orm)$/.test(object)) &&
        !inside(node, (n) => isCallTo(n, 'runExactChanges'))
      )
        report('B-3', node, 'write without expected row count');
    }
    if (
      path === desired &&
      ['update', 'insert', 'delete'].includes(method) &&
      node.arguments[0] &&
      memberName(node.arguments[0]) === 'hostDesiredObjects' &&
      !withinFunction(node, 'applyDesiredObjectDecisionInTx')
    )
      report('B-1', node, 'host_desired_objects mutation outside the single apply');
    if (method === 'validateHostDesiredObjectAdmission' && path !== desired)
      report('B-4', node, 'admission outside Core owner');
  }
  if (
    ts.isPropertyAssignment(node) &&
    node.name.getText() === '[VALIDATED_DESIRED_ADMISSION_BRAND]' &&
    (path !== desired || !withinFunction(node, 'validateHostDesiredObjectAdmission'))
  )
    report('B-4', node, 'validated brand minted outside admission');
  if (
    ts.isPropertyAssignment(node) &&
    node.name.getText() === 'kind' &&
    node.initializer.text === 'complete-handoff'
  ) {
    const fn = withinFunction(node, 'reconcileNativeHandoffOutboxInner');
    const before = fn && fn.getText().slice(0, node.getStart() - fn.getStart());
    if (
      path !== desired ||
      !before ||
      !isCallTo(node.parent.parent, 'runDesiredTransaction') ||
      node.parent.parent.arguments[2] !== node.parent ||
      !node.parent.properties.some(
        (p) => ts.isShorthandPropertyAssignment(p) && p.name.text === 'receiverDecision'
      ) ||
      !before.includes('const { state, prep } = loadTargetDecisionState(') ||
      !before.includes('const outboxRow = state.pendingOutbox.find(') ||
      !before.includes("outboxRow.state !== 'pending'") ||
      !before
        .replace(/\s+/g, ' ')
        .includes(
          "const nativeVerified = obligationHooks.verifyNativeHandoffReceipt({ targetId: input.targetId, objectId: input.objectId, handoffKind: input.handoffKind, originalKey: outboxRow.originalKey, resultDigest: outboxRow.resultDigest, meta: { ...outboxRow.rawProjection }, }) === true; if (nativeVerified) { receiverDecision = 'verified'; }"
        )
    )
      report('B-5', node, 'completion without Native and Core verification');
  }
  if (
    ts.isObjectLiteralExpression(node) &&
    entryOwners.has(path) &&
    node.properties.some(
      (p) =>
        p.name?.text === 'provedNotCommitted' && p.initializer?.kind === ts.SyntaxKind.TrueKeyword
    ) &&
    (/tenure_mismatch/.test(node.getText()) ||
      inside(
        node,
        (n) =>
          ts.isIfStatement(n) &&
          /isOriginalConnectionCurrent|isConnectionCurrent/.test(n.expression.getText())
      ))
  )
    report('A1b', node, 'Main cannot prove non-commit from tenure');
  if (
    path === client &&
    ts.isClassElement(node) &&
    node.name &&
    !ts.isPrivateIdentifier(node.name) &&
    (['entry', 'openings', 'reader', 'reconciler', 'request', 'getOpeningRef'].includes(
      node.name.text
    ) ||
      /@internal\b/.test(node.getFullText().slice(0, node.getLeadingTriviaWidth())))
  )
    report('A2i', node, 'implementation member exposed');
  if (
    ts.isFunctionDeclaration(node) &&
    node.name?.text === 'getControlStoreWorkerClient' &&
    node.type?.getText() !== 'ControlStorePort'
  )
    report('a', node, 'expected explicit public port');
  if (
    mainEntryModules.has(path) &&
    ((ts.isParameter(node) &&
      /^(sqlite|openReadConnection|openServerOwnerReadConnection|openReader)$/.test(
        node.name.getText()
      )) ||
      (ts.isTypeReferenceNode(node) &&
        /^(?:Database(?:\.Database)?|ServerOwnerReadConnectionOpener)$/.test(
          node.typeName.getText()
        )) ||
      ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        memberName(node) === 'sqlite') ||
      ((ts.isPropertySignature(node) || ts.isBindingElement(node)) &&
        (node.propertyName ?? node.name).getText() === 'sqlite')) &&
    !(
      path === 'storage/core-write-ports.ts' &&
      inside(
        node,
        (n) => ts.isInterfaceDeclaration(n) && n.name.text === 'CoreWriteControlStoreDecisionPort'
      )
    )
  )
    report('A2iii', node, 'Main SQLite handle, callback or injected opener');
  if (
    ts.isVariableDeclaration(node) &&
    ['inFlightExchangeByConnection', 'inFlightExchangeByTarget'].includes(node.name.getText()) &&
    (path !== exchange || inside(node, ts.isFunctionLike))
  )
    report('A3', node, 'Sync lock must be module-wide');
  if (
    ts.isMethodDeclaration(node) &&
    node.name.getText() === 'registerActiveConnection' &&
    (path !== transport || !node.body?.getText().includes('connectionRevoker'))
  )
    report('A3', node, 'replacement must revoke prior connection');
  if (
    ts.isObjectLiteralExpression(node) &&
    withinFunction(node, 'reattachHostAndReopen') &&
    node.properties.some((p) => p.initializer?.text === 'core-write-active-connection')
  )
    report('A3', node, 'reopen cannot restore Ready');
  if (
    (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) &&
    path !== operationTable &&
    /^(?:close-disconnected|close-connected|close-allocated):/.test(node.text)
  )
    report('A4', node, 'construct occurrence with the shared codec');
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
    memberName(node.left) === 'originalKey' &&
    entryOwners.has(path)
  )
    report('A7', node, 'caller key cannot override table address');
  if (
    ts.isPropertyAssignment(node) &&
    node.name.getText() === 'want' &&
    node.initializer.getText().includes('forget') &&
    (path === decide || path === desired)
  ) {
    const fn = inside(node, ts.isFunctionLike);
    if (
      path !== decide ||
      !(
        inside(node, guardedPriorEpochOmission) ||
        (withinFunction(node, 'decideWithdrawRecord') &&
          inside(
            node,
            (n) =>
              ts.isIfStatement(n) &&
              n.thenStatement.pos <= node.pos &&
              node.end <= n.thenStatement.end &&
              n.expression.getText().replace(/\s+/g, ' ') ===
                "existing.contactLevel === 0 && canDischargeToForget(cancelCandidate, existing.handoff.state === 'pending', false)" &&
              node.parent.properties.some(
                (p) => ts.isSpreadAssignment(p) && p.expression.getText() === 'cancelCandidate'
              )
          )) ||
        (fn &&
          ['releaseProof', 'hasBlockingDuty', 'pendingNativeHandoff'].every((p) =>
            fn.getText().includes(p)
          ))
      )
    )
      report('B-2', node, 'Forget must pass release, duty and handoff checks');
  }
  if (
    (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
    node.type.getText() === 'ValidatedDesiredAdmission'
  )
    report('B-4', node, 'admission must be validated, not asserted');
  if (
    (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
    node.name.getText() === 'originalExecution' &&
    (path === exchange ||
      path === 'runtime/nanohost-session-dispatch.ts' ||
      path === client ||
      inside(node, (n) => isCallTo(n, 'settlePreparedImage')))
  )
    report('B-5', node, 'Main cannot supply original execution');
}

// A completion uses the image projection reloaded in the deciding transaction.
// Check the chain through the actual owners. A boolean on the event proves nothing.
function checkHandoffReload(files, add) {
  const obligations = 'storage/host-desired-obligations.ts';
  const sources = new Map();
  function requireSteps(path, name, ...steps) {
    if (!sources.has(path))
      sources.set(
        path,
        ts.createSourceFile(path, files.get(path) ?? '', ts.ScriptTarget.Latest, true)
      );
    const source = sources.get(path);
    const fn = source.statements.find((n) => ts.isFunctionDeclaration(n) && n.name.text === name);
    const body =
      fn?.body
        ?.getText()
        .replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')
        .replace(/\s+/g, ' ') ?? '';
    let offset = 0;
    for (const step of steps) {
      const found = body.indexOf(step, offset);
      if (found < 0) {
        add('B-5', path, fn ? line(source, fn) : 1, name + ' requires ' + step);
        return;
      }
      offset = found + step.length;
    }
  }
  requireSteps(
    desired,
    'reconcileNativeHandoffOutboxInTx',
    'if (!sqlite.inTransaction) { throw new ControlProductPreconditionError(); }',
    'reconcileNativeHandoffOutboxInner(sqlite, rawInput, obligationHooks)'
  );
  requireSteps(
    desired,
    'reconcileNativeHandoffOutboxInner',
    'const orm = drizzle(sqlite);',
    'const { state, prep } = loadTargetDecisionState({ orm,',
    "let receiverDecision: 'pending' | 'verified' | 'refused' = 'pending';",
    "if (outboxRow.projection.handoffKind === 'sandbox-runtime')",
    "meta: { ...outboxRow.rawProjection }, }) === true; if (nativeVerified) { receiverDecision = 'verified'; } }",
    "const reply = runDesiredTransaction( sqlite, state, { kind: 'complete-handoff',"
  );
  requireSteps(
    desired,
    'loadTargetDecisionState',
    "const image = outboxOf(record.objectId).find((row) => row.handoffKind === 'image-prepared');",
    "return obligationHooks.resolveDesiredObjectFacts({ mode: 'reload',",
    "imageHandoff: image?.projection.handoffKind === 'image-prepared' ? image.projection : null,",
    'hydrateRecordState({ row, outboxRowsForObject: outboxOf(row.objectId), resolveReloadFacts,'
  );
  requireSteps(desired, 'hydrateRecordState', 'const facts = input.resolveReloadFacts(parsed);');
  requireSteps(
    obligations,
    'createCoreHostObligationHooks',
    'return resolveDesiredObjectFactsInDb(db, writers, query);'
  );
  requireSteps(
    obligations,
    'resolveDesiredObjectFactsInDb',
    "if (query.object.kind === 'image') return resolveImageFacts(db, query);"
  );
  requireSteps(
    obligations,
    'resolveImageFacts',
    'if (metaRef.executionId !== found.executionId || metaRef.stepId !== found.stepId) { throw factRefusal(',
    'readExecutionJournalRoot(db, execution)',
    'readExecutionJournalInvocation(db, ref)',
    'const handoff = query.imageHandoff; if (handoff !== null && handoff.originalExecutionRef !== null) {',
    'const digest = commandInputHash(settlement);',
    "if ( (root.phase !== 'closed' && !(failure && root.phase === 'closing')) || step.state !== (failure ? 'failed' : 'completed') || handoff.acquisitionDecisionDigest !== digest || !isDeepStrictEqual(step.control.outputRefs, [digest]) ) { throw factRefusal("
  );
  requireSteps(
    decide,
    'decideCompleteHandoff',
    "if (event.receiverDecision === 'pending') { return noChangeOutput(state, null); }",
    "if (event.receiverDecision === 'refused')",
    "return refusedOutput(state, 'handoff_mismatch',",
    "outboxOps: [{ kind: 'complete', handoffId: event.handoffId, completedAt: event.observedAt }]"
  );
}

function check(input, mainModules = []) {
  const files = new Map([...input].filter(([path]) => production(path)));
  // Use the repository's existing workspace export resolution. Follow modules
  // reachable at runtime even if they are in a normally test-only directory.
  for (const path of mainModules) {
    if (!files.has(path)) files.set(path, readFileSync(join(root, path), 'utf8'));
  }
  const findings = [];
  const edges = new Map();
  const imports = [];
  const openerEdges = [];
  const accesses = [];
  const wireAccess = [];
  const reexports = [];
  const add = (rule, path, line, detail) => findings.push({ rule, path, line, detail });
  for (const path of [main, ...ownerExports.keys()]) {
    if (!files.has(path)) add(path === main ? 'b' : 'a', path, 1, 'missing required module');
  }
  for (const [path, text] of files) {
    const parsed = /\b(?:require|createRequire)\b/.test(text) ? bindSource(path, text) : undefined;
    const source = parsed?.source ?? ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    if (source.parseDiagnostics.length) throw new Error(`Cannot parse ${path}`);
    const origin =
      parsed &&
      bindingOrigin(parsed.checker, {
        moduleKind: (name) => (/^(?:node:)?module$/.test(name) ? 'module' : undefined),
        member: (m, n) => (m === 'module' && n === 'createRequire' ? 'requireFactory' : undefined),
        global: (n) => (n === 'require' ? 'require' : undefined),
      });
    const report = (rule, node, detail) => add(rule, path, line(source, node), detail);
    if (path === types) {
      for (const statement of source.statements) {
        if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) continue;
        if (
          (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
          !references(statement, origin)?.[1] &&
          (statement.moduleSpecifier || statement.isTypeOnly)
        )
          continue;
        report('a', statement, 'expected a type-only declaration');
      }
      walk(source, (node) => {
        if (!ts.isPropertySignature(node) && !ts.isMethodSignature(node)) return;
        const name = ts.isComputedPropertyName(node.name)
          ? literal(node.name.expression)
          : node.name.text;
        if (
          /^(?:id|attemptId|requestId|commandId|hostIncarnation|wireEnvelope|envelope|protocolVersion|transferList|framing|decisionCell)$/i.test(
            name
          )
        )
          report('a', node, `wire field ${name} in public types`);
      });
    }
    const allowed = ownerExports.get(path);
    if (allowed) {
      const actual = exportsOf(source);
      const missing = allowed.filter((name) => !actual.has(name));
      const extra = [...actual].filter((name) => !allowed.includes(name));
      if (extra.length) add('a', path, 1, `unexpected exports ${extra.sort().join(', ')}`);
      if (missing.length) add('a', path, 1, `missing exports ${missing.sort().join(', ')}`);
    }
    const deps = [];
    edges.set(path, deps);
    walk(source, (node) => {
      checkAuthority(path, node, report);
      const ref = references(node, origin);
      if (ref?.[0]) {
        const [spec, live] = ref;
        const target = modulePath(path, spec, files);
        if (live && files.has(target)) deps.push(target);
        if (live && legacyOpeners.has(target)) openerEdges.push([path, line(source, node), target]);
        if (live && driver.test(spec)) imports.push({ path, line: line(source, node), spec });
        if (privateModules.has(target) && path !== entry)
          wireAccess.push([path, line(source, node), `imports ${target}`]);
        if (live && ts.isExportDeclaration(node)) {
          if (!node.exportClause) reexports.push({ path, target });
          else if (ts.isNamedExports(node.exportClause)) {
            for (const item of node.exportClause.elements)
              if (!item.isTypeOnly) {
                reexports.push({
                  path,
                  target,
                  from: (item.propertyName ?? item.name).text,
                  to: item.name.text,
                });
              }
          }
        }
      }
      if (!path.startsWith('../') && path !== entry && !unrelatedPosts.has(path)) {
        const member = ts.isPropertyAccessExpression(node)
          ? node.name.text
          : ts.isElementAccessExpression(node)
            ? literal(node.argumentExpression)
            : ts.isBindingElement(node)
              ? (node.propertyName ?? node.name).text
              : undefined;
        if (member === 'postMessage')
          wireAccess.push([path, line(source, node), 'accesses postMessage outside the entry']);
      }
      checkSql(path, node, report, (at, table, writes) =>
        accesses.push([path, line(source, at), table, writes])
      );
    });
  }
  const fromMain = reachable(edges, [main, ...mainModules]);
  const fromWorker = reachable(edges, workerRoots);
  const workerOnly = (path) => fromWorker.has(path) && !fromMain.has(path);
  // Main imports only query types. Executable selectors belong to the snapshot Worker.
  for (const owner of ['storage/nanohost-core-reads.ts', 'storage/core-write-reads.ts']) {
    if (files.has(owner) && !workerOnly(owner))
      add('A2iii', owner, 1, 'Native journal and snapshot query owners must be worker-only');
  }
  for (const [path, position, detail] of wireAccess) {
    if (!workerOnly(path)) add('c', path, position, detail);
  }
  // A reader with a write becomes a write owner again for both b1 and b2.
  const activeOwners = new Set(w1Owners);
  for (const [path, , , writes] of accesses)
    if (writes && receiptReaders.has(path)) activeOwners.add(path);
  for (const [path, position, target] of openerEdges) {
    if (activeOwners.has(path)) add('b', path, position, `b1 imports opener ${target}`);
  }
  for (const { path, line, spec } of imports) {
    if (activeOwners.has(path)) add('b', path, line, `b1 imports driver ${spec}`);
  }
  // b2 counts modules. Pure worker modules may own SQL. The sealed
  // owners must never become runtime dependencies of Main.
  const blocked = new Map();
  for (const path of [receipt, receiptWrites, desired]) {
    if (files.has(path) && !workerOnly(path)) blocked.set(path, 1);
  }
  const reads = new Map();
  for (const [path, position, table, writes] of accesses) {
    const baseline = receiptReaders.get(path);
    if (baseline) {
      const n = (reads.get(path) ?? 0) + 1;
      reads.set(path, n);
      if (writes || table !== baseline.table)
        add('b', path, position, `b2 ${table} outside read-only allowance`);
      else if (n > baseline.limit) add('b', path, position, `b3 ${table} SELECT baseline exceeded`);
      continue;
    }
    if (workerOnly(path)) continue;
    if (writes || activeOwners.has(path) || (fromMain.has(path) && fromWorker.has(path))) {
      if (!blocked.has(path)) blocked.set(path, position);
    } else if (fromMain.has(path)) {
      add('b', path, position, `b3 Main reads ${table}`);
    }
  }
  for (const [path, position] of blocked) {
    const callers = [...fromMain].filter((parent) => edges.get(parent)?.includes(path));
    add(
      'b',
      path,
      position,
      `b2 ${fromWorker.has(path) ? 'mixed' : 'non-worker'} SQL owner, imported by ${callers.join(', ') || 'no Main importer'}`
    );
  }
  checkWriterCalls(files, edges, reexports, fromMain, fromWorker, add);
  if (mainModules.length || files.has('storage/host-desired-obligations.ts'))
    checkHandoffReload(files, add);
  checkWorkspaceLifecycleGate(files, add);
  decisionCalls(files, edges, reexports, add);
  return findings;
}

function isCallTo(node, name) {
  return (
    ts.isCallExpression(node) &&
    ((ts.isIdentifier(node.expression) && node.expression.text === name) ||
      (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === name))
  );
}
function isDirectLifecycleGateStmt(stmt) {
  return (
    ts.isExpressionStatement(stmt) &&
    isCallTo(stmt.expression, 'enforceWorkspaceLifecycleInTxHelper')
  );
}
function isUnconditionalCheckpointGateStmt(stmt) {
  return (
    isDirectLifecycleGateStmt(stmt) ||
    (ts.isTryStatement(stmt) &&
      stmt.tryBlock.statements.length > 0 &&
      isDirectLifecycleGateStmt(stmt.tryBlock.statements[0]))
  );
}
function isCheckpointOpCondition(expr) {
  if (
    !ts.isBinaryExpression(expr) ||
    expr.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken
  )
    return false;
  const side = (a, b) =>
    ts.isPropertyAccessExpression(a) && a.name.text === 'operation' && literal(b) === 'checkpoint';
  return side(expr.left, expr.right) || side(expr.right, expr.left);
}
function containsCheckpointWrite(node) {
  let found = false;
  walk(node, (n) => {
    if (
      !found &&
      (isCallTo(n, 'drainWorkspaceAgents') || isCallTo(n, 'checkpoint') || isCallTo(n, 'pragma'))
    ) {
      found = true;
    }
  });
  return found;
}
// 01:59Z SUP-ANSWER subrule (d): exactly one production commitWithDecisionWord call
// (control-store-worker.ts), with enforceWorkspaceLifecycleInTxHelper as the first statement
// of its SQLite callback before any branch or write; checkpoint op runs the gate unconditionally
// at entry before truncate/drainWorkspaceAgents/checkpoint writes.
function checkWorkspaceLifecycleGate(files, add) {
  const commitCalls = [];
  let checkpointBlocks = 0;
  for (const [path, text] of files) {
    if (
      path !== worker &&
      !text.includes('commitWithDecisionWord') &&
      !text.includes('drainWorkspaceAgents')
    )
      continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    walk(source, (node) => {
      if (isCallTo(node, 'commitWithDecisionWord')) {
        commitCalls.push({ path, source, node });
      }
      if (path === worker && ts.isIfStatement(node) && isCheckpointOpCondition(node.expression)) {
        checkpointBlocks++;
        if (!ts.isBlock(node.thenStatement)) {
          add(
            'd',
            worker,
            line(source, node),
            'checkpoint branch must be a block with unconditional lifecycle gate'
          );
          return;
        }
        const stmts = node.thenStatement.statements;
        let gateIndex = -1;
        let firstWriteIndex = -1;
        for (let i = 0; i < stmts.length; i++) {
          if (gateIndex === -1 && isUnconditionalCheckpointGateStmt(stmts[i])) gateIndex = i;
          if (firstWriteIndex === -1 && containsCheckpointWrite(stmts[i])) firstWriteIndex = i;
        }
        if (gateIndex === -1 || (firstWriteIndex !== -1 && gateIndex > firstWriteIndex)) {
          add(
            'd',
            worker,
            line(source, node),
            'checkpoint operation must call enforceWorkspaceLifecycleInTxHelper unconditionally before drainWorkspaceAgents/checkpoint writes'
          );
        }
      }
    });
  }
  if (commitCalls.length === 0) {
    add('d', worker, 1, 'missing production commitWithDecisionWord call');
  } else {
    if (commitCalls.length > 1) {
      for (const call of commitCalls) {
        add(
          'd',
          call.path,
          line(call.source, call.node),
          `commitWithDecisionWord has ${commitCalls.length} production calls; expected exactly 1 in ${worker}`
        );
      }
    }
    for (const call of commitCalls) {
      if (call.path !== worker) {
        add(
          'd',
          call.path,
          line(call.source, call.node),
          `commitWithDecisionWord called outside ${worker}`
        );
        continue;
      }
      const cb = call.node.arguments[1];
      const firstStmt =
        cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && ts.isBlock(cb.body)
          ? cb.body.statements[0]
          : undefined;
      if (!firstStmt || !isDirectLifecycleGateStmt(firstStmt)) {
        add(
          'd',
          call.path,
          line(call.source, firstStmt ?? call.node),
          'commitWithDecisionWord SQLite callback must call enforceWorkspaceLifecycleInTxHelper as its first statement before any branch or write'
        );
      }
    }
  }
  if (files.has(worker) && checkpointBlocks === 0) {
    add('d', worker, 1, 'missing checkpoint operation lifecycle gate block');
  }
}

// All fixtures run through the production scanner. Each mutation must fail
// precisely its own rule. The controls contain real module and call edges.
function examples() {
  const stub = (path, except) =>
    ownerExports
      .get(path)
      .filter((name) => name !== except)
      .map((name) => `export const ${name} = 1;`)
      .join('\n');
  const green = new Map([
    [client, stub(client)],
    [readerEntry, "import './core-write-c2a-read-worker.js';"],
    [
      reader,
      'import type { Command } from "./control-store-worker-protocol.js"; port.postMessage(reply);',
    ],
    [
      types,
      ownerExports
        .get(types)
        .map((name) => `export type ${name} = { value:string };`)
        .join('\n'),
    ],
    [
      main,
      "import { getControlStoreWorkerClient } from './storage/control-store-worker-client.js'; import './workspace-materials.js';",
    ],
    [
      entry,
      stub(entry) +
        "import type { Command } from './control-store-worker-protocol.js'; function send() { worker.postMessage({}); }",
    ],
    [
      worker,
      "import { lookupDecidingReceiptInTx as decide } from './core-write-receipts.js'; decide(); import './nanohost-desired-objects-native.js'; import './receipt-table-writes.js'; import '../runtime/mixed.js'; import '../runtime/step-reader.js'; import './sandbox-participant-native.js'; import '../workspace-materials.js'; owner.writer.commitWithDecisionWord({}, (sqlite) => { enforceWorkspaceLifecycleInTxHelper(); }); if (request.operation === 'checkpoint') { try { enforceWorkspaceLifecycleInTxHelper(); } catch { return; } if (request.truncate) drainWorkspaceAgents(); owner.writer.checkpoint(); }",
    ],
    [
      receipt,
      stub(receipt, 'lookupDecidingReceiptInTx') +
        "export function lookupDecidingReceiptInTx() { db.prepare('SELECT 1 FROM idempotency_requests'); }",
    ],
    [
      decide,
      stub(decide, 'decideDesiredObjectTransition') +
        'export function decideDesiredObjectTransition() {}',
    ],
    [
      desired,
      stub(desired, 'applyNanoHostDesiredObjectsMutation') +
        "import * as transitions from './desired-object-decide.js'; export function applyNanoHostDesiredObjectsMutation(){ transitions.decideDesiredObjectTransition(); } function applyDesiredObjectDecisionInTx(){ runExactChanges(1, 'delete', db.delete(schema.hostDesiredObjects)); }",
    ],
    [
      receiptWrites,
      "db.exec('INSERT INTO idempotency_requests VALUES (?)'); db.exec('DELETE FROM lifecycle_original_commits');",
    ],
    ['storage/sandbox-participant-native.ts', 'recordDurableOriginalCommitInTransaction();'],
    ['runtime/worker-storage-bindings.ts', ''],
    ['runtime/mixed.ts', 'db.select().from(schema.hostDesiredObjects);'],
    ['runtime/step-reader.ts', "db.prepare('SELECT * FROM control_execution_steps')"],
    ['storage/db.ts', "import Database from 'better-sqlite3';"],
    ['storage/bridge.ts', "export {openCoreReadDb as open} from './db.js';"],
    ['workspace-materials.ts', 'recordControlCommandRequestRecordInDb();'],
    [
      'runtime/record-bridge.ts',
      "export { recordControlCommandRequestRecordInDb as save } from './writes.js';",
    ],
    ['runtime/misc.test.ts', "import Database from 'better-sqlite3';"],
  ]);
  const samples = [
    ...w1EntrySamples,
    ...w1StoreSamples,
    [
      'a',
      receipt,
      'export function formatCoreWriteReceiptKey() {}',
      'function formatCoreWriteReceiptKey() {}',
    ],
    ['a', decide, 'export type DesiredObjectKind = string;', 'type DesiredObjectKind = string;'],
    [
      'a',
      desired,
      'export function validateHostObjectStatusForObject() {}',
      'function validateHostObjectStatusForObject() {}',
    ],
    [
      'a',
      types,
      'const runtime = 1; export { runtime as ControlSqlStatement };',
      'type Local = number;',
    ],
    [
      'a',
      types,
      'interface Request { attemptId: number }',
      'interface Request { batchSize: number }',
    ],
    [
      'c',
      main,
      'import type {Command} from "./storage/control-store-worker-protocol.js";',
      'import type {ControlSqlStatement} from "./storage/core-write-types.js";',
    ],
    [
      'c',
      main,
      'import "./storage/core-write-c2a-read-worker.js";',
      'import type { Read } from "./storage/core-write-c2a-read-worker.js";',
    ],
    ['a', types, 'interface Wrapper { envelope: unknown }', 'interface Wrapper { value: unknown }'],
    ['a', client, 'export { request as leak };', 'const local = 1;'],
    [
      'a',
      client,
      'export function getControlStoreWorkerClient() {}',
      '// All client exports present',
      true,
    ],
    ['a', client, 'export * from "./raw.js";', 'function post() {}'],
    [
      'b',
      client,
      'import Database from "better-sqlite3";',
      'import type Database from "better-sqlite3";',
    ],
    [
      'b',
      'runtime/worker-storage-bindings.ts',
      'export { default as Database } from "better-sqlite3";',
      'export { default as fs } from "node:fs";',
    ],
    [
      'b',
      main,
      'export * from "./storage/core-write-receipts.js";',
      'export type * from "./storage/core-write-receipts.js";',
    ],
    [
      'b',
      main,
      "coreDb.sqlite.prepare('SELECT * FROM host_desired_future');",
      "coreDb.sqlite.prepare('SELECT * FROM ordinary');",
    ],
    [
      'b',
      main,
      'orm.select().from(schema.hostDesiredObjects);',
      'orm.select().from(schema.ordinary);',
    ],
    [
      'b',
      main,
      'orm.update(schema.hostDesiredObjects).set({});',
      'orm.update(schema.ordinary).set({});',
    ],
    [
      'b',
      main,
      "db.exec('DELETE FROM host_desired_future');",
      "db.prepare('SELECT * FROM control_execution_steps');",
    ],
    [
      'b',
      main,
      "import {save as call} from './runtime/record-bridge.js'; call();",
      "import {save as call} from './runtime/record-bridge.js'; const ref=call;",
    ],
    [
      'b',
      main,
      "import * as tx from './writes.js'; tx.applyCommandInDb();",
      "import * as tx from './writes.js'; tx.readCommandInDb();",
    ],
    [
      'b',
      main,
      'recordDurableOriginalCommitInTransaction();',
      'const statement="recordDurableOriginalCommitInTransaction()";',
    ],
    ['b', 'workspace-materials.ts', 'recordControlCommandRequestRecordInDb();', 'const other=1;'],
    [
      'b',
      main,
      "import './storage/sandbox-participant-native.js';",
      "import type { Participant } from './storage/sandbox-participant-native.js';",
    ],
    [
      'b',
      'storage/command-request-records.ts',
      "import './db.js'; db.exec('UPDATE idempotency_requests SET expires_at = NULL');",
      "import './db.js'; db.prepare('SELECT * FROM idempotency_requests');",
    ],
    [
      'b',
      'storage/lifecycle-commit-p03.ts',
      "db.prepare('SELECT * FROM lifecycle_original_commits');".repeat(11),
      "db.prepare('SELECT * FROM lifecycle_original_commits');".repeat(10),
    ],
    [
      'b',
      main,
      "export * from './storage/receipt-table-writes.js';",
      "import type {Record} from './storage/receipt-table-writes.js';",
    ],
    ['b', client, "import {open} from './db.js';", "import type {open} from './db.js';"],
    ['b', main, "import './runtime/mixed.js';", "import './runtime/step-reader.js';"],
    ['b', main, "import './runtime/mixed.js';", "import type {X} from './runtime/mixed.js';"],
    ['b', main, "import './storage/core-write-receipts.js';", "import './storage/bridge.js';"],
    ['b', client, 'const db = await import("node:sqlite");', 'const db = await import("node:fs");'],
    [
      'b',
      entry,
      'const load=require; load("better-sqlite3");',
      'const load=require; load("node:fs");',
    ],
    [
      'c',
      main,
      'export type { Command } from "./storage/control-store-worker-protocol.js";',
      'export type { Result } from "./model.js";',
    ],
    [
      'c',
      main,
      'import { post as p } from "./storage/core-write-post.js";',
      'import { read } from "./model.js";',
    ],
    ['c', client, 'worker.postMessage(message);', 'const send = (input) => op(input);'],
    ['c', main, 'worker["postMessage"](message);', 'worker.on("message", f);'],
    [
      'd',
      worker,
      "db.exec('UPDATE host_native_handoff_outbox SET state = 1');",
      "db.exec('UPDATE ordinary SET state = 1');",
    ],
    [
      'd',
      worker,
      "db.exec('DELETE FROM host_desired_objects');",
      "db.exec('DELETE FROM ordinary');",
    ],
    [
      'd',
      worker,
      'db.prepare("select * FROM \\"lifecycle_original_commits\\"")',
      '// SELECT * FROM lifecycle_original_commits',
    ],
    [
      'd',
      worker,
      'sql\x60UPDATE idempotency_requests SET value = \x24{v}\x60',
      'sql\x60UPDATE ordinary SET value = \x24{v}\x60',
    ],
    [
      'd',
      main,
      "db.exec('UPDATE nanohost_runtime_targets SET ready = 0');",
      "db.exec('SELECT ready FROM nanohost_runtime_targets');",
    ],
    [
      'd',
      worker,
      'owner.writer.commitWithDecisionWord({}, (sqlite) => { enforceWorkspaceLifecycleInTxHelper(); });',
      '// Only one production commitWithDecisionWord call',
      false,
      'commitWithDecisionWord has 2 production calls',
    ],
    [
      'd',
      worker,
      "import { lookupDecidingReceiptInTx as decide } from './core-write-receipts.js'; decide(); import './nanohost-desired-objects-native.js'; import './receipt-table-writes.js'; import '../runtime/mixed.js'; import '../runtime/step-reader.js'; import './sandbox-participant-native.js'; import '../workspace-materials.js'; owner.writer.commitWithDecisionWord({}, (sqlite) => { if (isRefusalAudit) { apply(sqlite); return; } enforceWorkspaceLifecycleInTxHelper(); }); if (request.operation === 'checkpoint') { try { enforceWorkspaceLifecycleInTxHelper(); } catch { return; } owner.writer.checkpoint(); }",
      '// Gate is first statement of commitWithDecisionWord callback',
      true,
      'commitWithDecisionWord SQLite callback must call enforceWorkspaceLifecycleInTxHelper as its first statement',
    ],
    [
      'd',
      worker,
      "import { lookupDecidingReceiptInTx as decide } from './core-write-receipts.js'; decide(); import './nanohost-desired-objects-native.js'; import './receipt-table-writes.js'; import '../runtime/mixed.js'; import '../runtime/step-reader.js'; import './sandbox-participant-native.js'; import '../workspace-materials.js'; owner.writer.commitWithDecisionWord({}, (sqlite) => { enforceWorkspaceLifecycleInTxHelper(); }); if (request.operation === 'checkpoint') { if (request.requireWorkspaceArchiving) enforceWorkspaceLifecycleInTxHelper(); if (request.truncate) drainWorkspaceAgents(); owner.writer.checkpoint(); }",
      '// Checkpoint gate runs unconditionally before drainWorkspaceAgents/checkpoint',
      true,
      'checkpoint operation must call enforceWorkspaceLifecycleInTxHelper unconditionally',
    ],
    [
      'd',
      worker,
      green
        .get(worker)
        .replace(
          'enforceWorkspaceLifecycleInTxHelper();',
          'if (request.recover) { writeRecoveryRow(sqlite); } enforceWorkspaceLifecycleInTxHelper();'
        ),
      '// A recovery branch must not write before the lifecycle gate',
      true,
      'commitWithDecisionWord SQLite callback must call enforceWorkspaceLifecycleInTxHelper as its first statement',
    ],
    [
      'e',
      decide,
      stub(decide, 'decideDesiredObjectTransition') +
        'export type decideDesiredObjectTransition = number;',
      'function other(decideDesiredObjectTransition){decideDesiredObjectTransition();}',
      true,
    ],
    [
      'e',
      worker,
      "import { lookupDecidingReceiptInTx as choose } from './core-write-receipts.js'; choose();",
      'function unrelated() {} unrelated();',
    ],
    [
      'e',
      desired,
      stub(desired, 'applyNanoHostDesiredObjectsMutation') +
        'export function applyNanoHostDesiredObjectsMutation() {}',
      '// Exactly one production call',
      true,
    ],
  ];
  for (const [rule, path, red, control, omit, expectedReason] of samples) {
    const run = (text, drop) =>
      check(new Map([...green, [path, `${drop ? '' : (green.get(path) ?? '')}\n${text}`]]));
    assert.deepEqual(run(control, false), [], `${rule} rejected its control`);
    const hits = run(red, omit);
    if (expectedReason) {
      assert(
        hits.length > 0 && hits.every((hit) => hit.detail.startsWith(expectedReason)),
        `Expected ${expectedReason}, got ${JSON.stringify(hits)}`
      );
    }
    if (path === 'storage/command-request-records.ts' && red.includes("import './db.js'")) {
      assert(hits.some((hit) => hit.detail.startsWith('b1 ')));
      assert(hits.some((hit) => hit.detail.startsWith('b2 ')));
    }
    assert.deepEqual(
      [...new Set(hits.map((hit) => hit.rule))],
      [rule],
      `${rule} missed its violation: ${red}`
    );
  }
  assert.deepEqual(new Set(samples.map((s) => s[0])), new Set(Object.keys(rules)));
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
}

examples();
if (!process.argv.includes('--samples-only')) {
  const repository = fileURLToPath(new URL('..', import.meta.url));
  const mainModules = scanMainSyncApis(repository).modules.map((p) =>
    relative(root, join(repository, p)).split(sep).join('/')
  );
  const findings = check(new Map(files(root)), mainModules);
  for (const [id, title] of Object.entries(rules)) {
    const hits = findings.filter((f) => f.rule === id);
    console.log(`${(hits.length ? '[FAIL] ' : '[OK] ') + id} ${title} (${hits.length})`);
    for (const hit of hits) console.log(`  ${id} ${hit.path}:${hit.line} ${hit.detail}`);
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
