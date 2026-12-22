#!/usr/bin/env node
import { deepStrictEqual } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript6';
import { z } from 'zod';
import {
  CORE_OBJECT_CONTRACTS,
  LIFECYCLE_CONTRACT_COUNTS,
  LIFECYCLE_CONTRACT_VERSION,
  LIFECYCLE_EDGE_CONTRACTS,
} from '../packages/protocol/src/lifecycle-contract.ts';

const EXCLUDED_DIRS =
  /^(?:node_modules|dist|build|coverage|tests?|test-support|fixtures?|__tests__|__fixtures__|e2e)$/;

function productionFiles(root, includeTests = false) {
  const files = [];
  const walk = (directory) => {
    for (const item of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    )) {
      const fullPath = join(directory, item.name);
      if (
        item.isDirectory() &&
        (!EXCLUDED_DIRS.test(item.name) ||
          (includeTests && /^(?:tests?|__tests__|e2e)$/.test(item.name)))
      ) {
        walk(fullPath);
      }
      if (
        !item.isFile() ||
        !/\.[cm]?[jt]sx?$/.test(item.name) ||
        (!includeTests && /\.(?:test|spec)\.[^.]+$/.test(item.name))
      ) {
        continue;
      }
      files.push(fullPath);
    }
  };
  for (const directory of includeTests
    ? ['apps', 'packages', 'tests', 'scripts']
    : ['apps', 'packages']) {
    const fullPath = join(root, directory);
    if (existsSync(fullPath)) walk(fullPath);
  }
  return files;
}

const text = z.string().regex(/\S/, 'expected non-blank text');
const list = z.array(text);
const nonempty = list.min(1);
const record = z.strictObject;
const guarantee = z.enum(['G1', 'G2', 'G3', 'G4', 'G5', 'G6']);
const count = z.int().nonnegative();
const object = record({
  name: text,
  store: text,
  owner: text,
  states: list,
  terminal: list,
  transitions: list,
  fields: nonempty.optional(),
  state_guarantees: z.record(text, z.array(guarantee).min(1)).optional(),
});
const edge = record({
  id: text,
  object: text,
  from: text,
  to: text,
  trigger: text,
  guard: text,
  writer: text,
  protocol: text,
  effects: text,
  premises: nonempty,
  exit: record({ deadline: text, disposition: text }),
  guarantees: z.array(guarantee).min(1).optional(),
});
const participant = record({
  identity: record({
    record: text,
    meaning: text,
    key: nonempty,
    immutable_subject: nonempty,
    unique: text,
    retained: text,
  }),
  admission: record({
    operation: text,
    owner: text,
    initial_state: text,
    allowed_sandbox_states: nonempty,
    predicate: text,
    commit: text,
    exposure: text,
    guarantees: z.array(guarantee).min(1),
    handoff: text,
    limits: text,
    bind: text,
  }),
  disposal: record({ member: text, whole: text, unresolved: text, capture: text }),
  occupancy: record({ sandbox: text, volume: text, ready: text }),
  task_barrier: text,
});
const schema = record({
  kind: z.literal('openkit-target-lifecycle-contract'),
  version: z.literal('v3.1'),
  schemaVersion: z.literal(1),
  counts: record({
    objects: count,
    lifecycle_objects: count,
    non_lifecycle_objects: count,
    states: count,
    non_terminal_states: count,
    terminal_states: count,
    transitions: count,
    protocols: count,
    premises: count,
  }),
  owners: nonempty,
  objects: z.array(object).min(1),
  transitions: z.array(edge).min(1),
  protocols: z.array(record({ id: text, rule: text })),
  premises: z.array(record({ id: text, statement: text })),
  guarantees: z.array(record({ id: text, rule: text })),
  retained_guarantees: z.array(record({ id: text, subject: text, rule: text })),
  participant_contract: participant,
  thread_binding: z.record(text, text),
  delete_repeat: z.record(text, text),
  delta: z.record(text, z.unknown()),
});

function unique(values, label) {
  const seen = new Set();
  for (const value of values) {
    if (seen.has(value)) throw Error(`${label}: duplicate ${value}`);
    seen.add(value);
  }
  return seen;
}

function known(values, value, label) {
  if (!values.has(value)) throw Error(`${label}: unknown ${value}`);
}

function vocabulary(rows, expected, label) {
  const actual = unique(
    rows.map((row) => row.id),
    label
  );
  const required = new Set(expected);
  for (const id of required) known(actual, id, label);
  for (const id of actual) known(required, id, label);
  return actual;
}

/** Check the target graph and its evidence contracts independently of current runtime code. */
export function validateLifecycleContract(candidate) {
  const model = schema.parse(candidate);
  const owners = unique(model.owners, 'owners');
  const protocols = vocabulary(model.protocols, ['P1', 'P2', 'P3', 'P4', 'L0'], 'protocols');
  const premises = vocabulary(
    model.premises,
    ['PM1', 'PM2', 'PM3', 'PM4', 'PM5', 'PM6', 'PM7', 'PM8', 'PM9'],
    'premises'
  );
  vocabulary(model.guarantees, guarantee.options, 'guarantees');
  vocabulary(model.retained_guarantees, ['D1', 'D2', 'D3', 'D4', 'D5'], 'retained_guarantees');
  unique(
    model.objects.map((obj) => obj.name),
    'objects'
  );
  const objects = new Map(model.objects.map((obj) => [obj.name, obj]));
  const edges = unique(
    model.transitions.map((transition) => transition.id),
    'transitions'
  );
  const byId = new Map(model.transitions.map((transition) => [transition.id, transition]));
  for (const t of model.transitions) {
    const obj = objects.get(t.object);
    if (!obj) throw Error(`${t.id}: unknown object ${t.object}`);
    if (t.writer !== obj.owner) throw Error(`${t.id}: writer must match owner ${obj.owner}`);
    if (!obj.states.includes(t.from)) throw Error(`${t.id}: unknown source ${t.from}`);
    if (!obj.states.includes(t.to)) throw Error(`${t.id}: unknown target ${t.to}`);
    if (obj.terminal.includes(t.from)) throw Error(`${t.id}: terminal source ${t.from}`);
    if (t.from === t.to) throw Error(`${t.id}: lifecycle edge must change state`);
    if (!obj.transitions.includes(t.id))
      throw Error(`${t.id}: absent from ${obj.name} transition index`);
    if (t.protocol !== 'none') known(protocols, t.protocol, t.id);
    for (const id of unique(t.premises, t.id)) known(premises, id, t.id);
  }

  let states = 0;
  let terminal = 0;
  let lifecycles = 0;
  for (const obj of model.objects) {
    known(owners, obj.owner, obj.name);
    const local = unique(obj.states, obj.name);
    const finals = unique(obj.terminal, obj.name);
    for (const state of finals) known(local, state, obj.name);
    const exits = new Set();
    for (const id of unique(obj.transitions, obj.name)) {
      const t = byId.get(id);
      if (t?.object !== obj.name) throw Error(`${obj.name}: invalid transition index entry ${id}`);
      exits.add(t.from);
    }
    for (const state of local) {
      if (!finals.has(state) && !exits.has(state))
        throw Error(`${obj.name}.${state}: missing exit`);
    }
    states += local.size;
    terminal += finals.size;
    if (local.size) lifecycles++;
  }

  const membership = model.participant_contract;
  const member = objects.get(membership.identity.record);
  if (
    !member ||
    member.name !== 'SandboxParticipant' ||
    member.owner !== membership.admission.owner
  )
    throw Error('participant admission requires its object owner');
  if (!member.state_guarantees) throw Error('participant state guarantees required');
  for (const state of member.states)
    known(new Set(Object.keys(member.state_guarantees)), state, 'participant guarantees');
  for (const state of Object.keys(member.state_guarantees))
    known(new Set(member.states), state, 'participant guarantees');
  known(
    new Set(member.states.filter((s) => !member.terminal.includes(s))),
    membership.admission.initial_state,
    'participant admission'
  );
  for (const state of membership.admission.allowed_sandbox_states)
    known(new Set(objects.get('Sandbox')?.states), state, 'participant placement');
  const measured = {
    objects: objects.size,
    lifecycle_objects: lifecycles,
    non_lifecycle_objects: objects.size - lifecycles,
    states,
    non_terminal_states: states - terminal,
    terminal_states: terminal,
    transitions: edges.size,
    protocols: protocols.size,
    premises: premises.size,
  };
  for (const [key, value] of Object.entries(measured)) {
    if (model.counts[key] !== value)
      throw Error(`counts.${key}: expected ${value}, found ${model.counts[key]}`);
  }
  return measured;
}

function graph(objects, edges) {
  return [
    objects
      .map(({ name, states, terminal, transitions }) => [
        name,
        [...states].sort(),
        [...terminal].sort(),
        [...transitions].sort(),
      ])
      .sort(),
    edges.map(({ id, object, from, to }) => [id, object, from, to]).sort(),
  ];
}

export function checkLifecycleTable(contract) {
  const counts = validateLifecycleContract(contract);
  const frozen = graph(contract.objects, contract.transitions);
  // SHA-256 of this projection of transitions-v3_1.frozen-1212.json, not of the mutable repo copy.
  if (
    createHash('sha256').update(JSON.stringify(frozen)).digest('hex') !==
    '13a4459c904d3359ecb2332a979e18c916f7862a31bb54090b22f248a2927c7d'
  ) {
    throw Error('docs/core/lifecycle-contract.json differs from the frozen v3.1 graph');
  }
  deepStrictEqual(LIFECYCLE_CONTRACT_VERSION, contract.version);
  deepStrictEqual(LIFECYCLE_CONTRACT_COUNTS, counts);
  deepStrictEqual(graph(CORE_OBJECT_CONTRACTS, LIFECYCLE_EDGE_CONTRACTS), frozen);
  return counts;
}

const fields = ['edgeId', 'object', 'currentState', 'nextState'];
/** work-lifecycle-native.ts:20 is the local Turn table Push 10 replaces. */
const CONST_EDGE_ALLOWLIST = new Set(['apps/nanocore/src/storage/work-lifecycle-native.ts:20']);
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

function literalText(node) {
  const current = unwrap(node);
  return current && ts.isStringLiteralLike(current) ? current.text : undefined;
}

function literalGateFields(argument, resolveConstText) {
  const values = new Map();
  argument = unwrap(argument);
  if (!argument || !ts.isObjectLiteralExpression(argument)) return values;
  for (const property of argument.properties) {
    const name = property.name;
    const key = name && ts.isComputedPropertyName(name) ? unwrap(name.expression) : name;
    const known =
      key &&
      (ts.isStringLiteralLike(key) ||
        ts.isNumericLiteral(key) ||
        (key === name && ts.isIdentifier(key)));
    // A spread or unknown computed key may override any preceding field.
    if (!known) values.clear();
    else {
      const initializer = ts.isPropertyAssignment(property) ? property.initializer : undefined;
      values.set(key.text, literalText(initializer) ?? resolveConstText(initializer));
    }
  }
  return values;
}

/** Use lexical symbols and import aliases only, not type or data-flow analysis. */
export function measureLifecycleSource(root) {
  const production = new Set(productionFiles(root));
  const files = productionFiles(root, true);
  const program = ts.createProgram(files, {
    allowJs: true,
    noLib: true,
    types: [],
    module: ts.ModuleKind.NodeNext,
  });
  const checker = program.getTypeChecker();
  const symbol = (name) => {
    const entry = checker.getSymbolAtLocation(name);
    return entry?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(entry) : entry;
  };
  const edges = new Map(
    LIFECYCLE_EDGE_CONTRACTS.map(({ id, object, from, to }) => [id, [id, object, from, to]])
  );
  const owners = new Map(CORE_OBJECT_CONTRACTS.map(({ name, ownerModule }) => [name, ownerModule]));
  const helpers = new Map();
  const callers = new Set();
  const mismatches = [];
  let literals = 0;
  let nonliteral = 0;
  const objectProperty = (literal, name) => {
    for (const property of literal.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const key = property.name;
      const text =
        key && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) ? key.text : undefined;
      if (text === name) return property.initializer;
    }
    return undefined;
  };
  const isConstAssertion = (node) => {
    while (node && ts.isParenthesizedExpression(node)) node = node.expression;
    if (!node || !ts.isAsExpression(node)) return false;
    const type = node.type;
    return (
      type.kind === ts.SyntaxKind.ConstKeyword ||
      (ts.isTypeReferenceNode(type) &&
        ts.isIdentifier(type.typeName) &&
        type.typeName.text === 'const')
    );
  };
  const resolveAsserted = (node, asserted = false, seen = new Set()) => {
    if (!node || seen.has(node)) return undefined;
    seen.add(node);
    while (
      node &&
      (ts.isParenthesizedExpression(node) ||
        ts.isNonNullExpression(node) ||
        ts.isSatisfiesExpression(node) ||
        ts.isTypeAssertionExpression(node))
    )
      node = node.expression;
    if (!node) return undefined;
    if (ts.isAsExpression(node))
      return resolveAsserted(node.expression, asserted || isConstAssertion(node), seen);
    if (!asserted && ts.isIdentifier(node)) {
      const declaration = symbol(node)?.declarations?.[0];
      return declaration &&
        ts.isVariableDeclaration(declaration) &&
        isConstAssertion(declaration.initializer)
        ? resolveAsserted(declaration.initializer, false, seen)
        : undefined;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const base = resolveAsserted(node.expression, asserted, seen);
      if (!base || !ts.isObjectLiteralExpression(base)) return undefined;
      const name = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : literalText(node.argumentExpression);
      const property = name && objectProperty(base, name);
      return property ? resolveAsserted(property, true, seen) : undefined;
    }
    if (!asserted) return undefined;
    return ts.isStringLiteralLike(node) ||
      ts.isObjectLiteralExpression(node) ||
      ts.isArrayLiteralExpression(node)
      ? node
      : undefined;
  };
  const resolveConstText = (node) => {
    const resolved = node && resolveAsserted(node);
    return resolved && ts.isStringLiteralLike(resolved) ? resolved.text : undefined;
  };
  const constObjects = (rootNode) => {
    const found = new Set();
    const visit = (child) => {
      const resolved = resolveAsserted(child);
      if (resolved && ts.isObjectLiteralExpression(resolved)) found.add(resolved);
      ts.forEachChild(child, visit);
    };
    if (rootNode) visit(rootNode);
    return found;
  };
  const edgeEntry = (initializer) => {
    const record = unwrap(initializer);
    if (record && ts.isObjectLiteralExpression(record)) {
      const from = literalText(objectProperty(record, 'from'));
      const to = literalText(objectProperty(record, 'to'));
      if (from !== undefined && to !== undefined)
        return { pair: true, object: literalText(objectProperty(record, 'object')), from, to };
    }
    const state = resolveConstText(initializer);
    return state === undefined ? undefined : { pair: false, state };
  };
  const propertyName = (property) => {
    const key = property.name;
    return key && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) ? key.text : undefined;
  };
  const fileLocalInit = (ident) => {
    if (!ident || !ts.isIdentifier(ident)) return undefined;
    let scope = ident.parent;
    while (scope) {
      let found;
      if (scope.statements) {
        for (const statement of scope.statements) {
          if (statement.getStart() >= ident.getStart()) break;
          if (!ts.isVariableStatement(statement)) continue;
          for (const declaration of statement.declarationList.declarations) {
            if (
              ts.isIdentifier(declaration.name) &&
              declaration.name.text === ident.text &&
              declaration.initializer
            )
              found = declaration.initializer;
          }
        }
      }
      if (found) return found;
      scope = scope.parent;
    }
    return undefined;
  };
  const declaredObject = (node) => {
    const value = unwrap(node);
    if (!value) return undefined;
    if (ts.isObjectLiteralExpression(value)) return value;
    if (!ts.isIdentifier(value)) return undefined;
    const literal = unwrap(fileLocalInit(value));
    return literal && ts.isObjectLiteralExpression(literal) ? literal : undefined;
  };
  const pairText = (initializer) => {
    const record = unwrap(initializer);
    if (record && ts.isArrayLiteralExpression(record)) {
      const from = literalText(record.elements[0]) ?? resolveConstText(record.elements[0]);
      const to = literalText(record.elements[1]) ?? resolveConstText(record.elements[1]);
      return from !== undefined && to !== undefined ? { from, to } : undefined;
    }
    if (record && ts.isObjectLiteralExpression(record)) {
      const from =
        literalText(objectProperty(record, 'from')) ??
        resolveConstText(objectProperty(record, 'from'));
      const to =
        literalText(objectProperty(record, 'to')) ?? resolveConstText(objectProperty(record, 'to'));
      const object =
        literalText(objectProperty(record, 'object')) ??
        resolveConstText(objectProperty(record, 'object'));
      return from !== undefined && to !== undefined ? { from, to, object } : undefined;
    }
    return undefined;
  };
  const tuplesFromMap = (map, objectText) => {
    const tuples = [];
    for (const property of map.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const id = propertyName(property);
      const pair = id && pairText(property.initializer);
      const object = objectText ?? pair?.object;
      if (!id || !pair || !object) continue;
      tuples.push([id, object, pair.from, pair.to]);
    }
    return tuples;
  };
  const indexedAccess = (node) => {
    const access = unwrap(node);
    if (!access || !ts.isElementAccessExpression(access)) return undefined;
    const index = unwrap(access.argumentExpression);
    const base = unwrap(access.expression);
    if (!index || !ts.isIdentifier(index) || !base) return undefined;
    return { index, base };
  };
  const indexedStateTuples = (argument) => {
    argument = unwrap(argument);
    if (!argument || !ts.isObjectLiteralExpression(argument)) return [];
    const field = (name) => objectProperty(argument, name);
    const edgeInit = unwrap(field('edgeId'));
    if (!edgeInit || !ts.isIdentifier(edgeInit)) return [];
    const objectText = literalText(field('object')) ?? resolveConstText(field('object'));
    const current = unwrap(field('currentState'));
    const next = unwrap(field('nextState'));
    const alias =
      current &&
      next &&
      ts.isPropertyAccessExpression(current) &&
      ts.isPropertyAccessExpression(next) &&
      ts.isIdentifier(current.expression) &&
      ts.isIdentifier(next.expression) &&
      current.expression.text === next.expression.text &&
      current.name.text === 'from' &&
      next.name.text === 'to';
    if (alias) {
      const access = indexedAccess(fileLocalInit(current.expression));
      const map =
        access && access.index.text === edgeInit.text ? declaredObject(access.base) : undefined;
      return map ? tuplesFromMap(map, objectText) : [];
    }
    const left = unwrap(current);
    const right = unwrap(next);
    const indexText = (node) => {
      const value = unwrap(node);
      return value && (ts.isStringLiteralLike(value) || ts.isNumericLiteral(value))
        ? value.text
        : undefined;
    };
    const indexedState = (node) => {
      const access = unwrap(node);
      if (!access || !ts.isElementAccessExpression(access)) return undefined;
      const index = indexText(access.argumentExpression);
      if (index !== '0' && index !== '1') return undefined;
      let base = unwrap(access.expression);
      if (base && ts.isIdentifier(base)) base = unwrap(fileLocalInit(base));
      const table = indexedAccess(base);
      if (!table || table.index.text !== edgeInit.text || !ts.isIdentifier(table.base))
        return undefined;
      return { index, base: table.base };
    };
    const leftState = indexedState(left);
    const rightState = indexedState(right);
    if (!leftState || !rightState || leftState.base.text !== rightState.base.text) return [];
    const map = declaredObject(leftState.base);
    if (!map) return [];
    const stateAt = (pair, index) => (index === '0' ? pair.from : pair.to);
    const tuples = [];
    for (const property of map.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const id = propertyName(property);
      const pair = id && pairText(property.initializer);
      const object = objectText ?? pair?.object;
      if (!id || !pair || !object) continue;
      tuples.push([id, object, stateAt(pair, leftState.index), stateAt(pair, rightState.index)]);
    }
    return tuples;
  };
  for (const file of files) {
    const source = program.getSourceFile(file);
    const path = relative(root, file).replaceAll('\\', '/');
    const line = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const isProduction = production.has(file);
    const exported = new Set(
      isProduction && source.symbol
        ? checker
            .getExportsOfModule(source.symbol)
            .map((entry) =>
              entry.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(entry) : entry
            )
        : []
    );
    const visit = (node, enclosing) => {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node)
      ) {
        const declaration = ts.isVariableDeclaration(node.parent) ? node.parent : node;
        const name = declaration.name;
        if (name && ts.isIdentifier(name) && exported.has(symbol(name))) enclosing = symbol(name);
      }
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression);
        const name = ts.isPropertyAccessExpression(callee)
          ? callee.name
          : ts.isElementAccessExpression(callee)
            ? callee.argumentExpression
            : callee;
        const target = symbol(name);
        if (isProduction && target && target !== enclosing) callers.add(target);
        const imported = checker.getSymbolAtLocation(name)?.declarations?.[0];
        if (
          target?.name === 'verifyLifecycleGate' ||
          ((ts.isIdentifier(name) || ts.isStringLiteralLike(name)) &&
            name.text === 'verifyLifecycleGate') ||
          (imported &&
            ts.isImportSpecifier(imported) &&
            imported.propertyName?.text === 'verifyLifecycleGate')
        ) {
          if (enclosing)
            helpers.set(enclosing, {
              key: `${path}:${enclosing.name}`,
              location: `${path}:${line(node)}`,
            });
          const argument = node.arguments[0];
          const allowlisted = (site) =>
            CONST_EDGE_ALLOWLIST.has(`${path}:${line(site)}`) ||
            [...constObjects(argument)].some((object) =>
              CONST_EDGE_ALLOWLIST.has(`${path}:${line(object)}`)
            );
          const values = literalGateFields(argument, resolveConstText);
          const tuple = fields.map((field) => values.get(field));
          const complete = tuple.every((value) => value !== undefined);
          const edgeId = values.get('edgeId');
          const object = values.get('object') ?? edges.get(edgeId)?.[1];
          const owner = values.get('ownerModule');
          if (owner !== undefined && owners.has(object) && owners.get(object) !== owner) {
            mismatches.push(
              `${path}:${line(node)} ${object} writer ${owner}; expected ${owners.get(object)}`
            );
          }
          if (!complete && edgeId !== undefined && !edges.has(edgeId)) {
            mismatches.push(`${path}:${line(node)} gate edge ${edgeId}; expected known edge`);
          }
          const tuples = complete ? [tuple] : indexedStateTuples(argument);
          if (tuples.length === 0) nonliteral++;
          else {
            literals += tuples.length;
            for (const tuple of tuples) {
              const expected = edges.get(tuple[0]);
              if (
                (!expected || expected.some((value, index) => value !== tuple[index])) &&
                !allowlisted(node)
              )
                mismatches.push(
                  `${path}:${line(node)} gate literals: ${tuple.join(' ')}; expected ${expected?.join(' ') ?? 'known edge'}`
                );
            }
          }
          for (const object of constObjects(argument)) {
            if (allowlisted(object)) continue;
            for (const property of object.properties) {
              if (!ts.isPropertyAssignment(property)) continue;
              const key = property.name;
              const id =
                key && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) ? key.text : undefined;
              const edge = id && edges.get(id);
              const entry = edge && edgeEntry(property.initializer);
              if (!entry) continue;
              const wrong = entry.pair
                ? (entry.object !== undefined && entry.object !== edge[1]) ||
                  entry.from !== edge[2] ||
                  entry.to !== edge[3]
                : entry.state !== edge[2] && entry.state !== edge[3];
              if (wrong)
                mismatches.push(
                  `${path}:${line(property)} as const edge ${id}: ${
                    entry.pair
                      ? `${entry.object ?? edge[1]} ${entry.from} ${entry.to}`
                      : entry.state
                  }; expected ${edge.join(' ')}`
                );
            }
          }
        }
      }
      ts.forEachChild(node, (child) => visit(child, enclosing));
    };
    visit(source);
  }
  return {
    literals,
    nonliteral,
    mismatches,
    unused: [...helpers].filter(([entry]) => !callers.has(entry)).map(([, site]) => site),
  };
}

export function checkLifecycleRepository() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
  const counts = checkLifecycleTable(read('../docs/core/lifecycle-contract.json'));
  const { literals, nonliteral, mismatches, unused } = measureLifecycleSource(root);
  console.log(
    `Lifecycle v3.1: ${counts.objects} objects, ${counts.states} states, ${counts.transitions} edges; ${literals} literal calls, ${nonliteral} non-literal calls, ${mismatches.length} mismatches, ${unused.length} helpers without production callers`
  );
  if (mismatches.length) throw Error(mismatches[0]);
}

if (import.meta.main) {
  try {
    const path = process.argv[2];
    if (path)
      console.log(JSON.stringify(checkLifecycleTable(JSON.parse(readFileSync(path, 'utf8')))));
    else checkLifecycleRepository();
  } catch (error) {
    console.error(`Lifecycle contract: ${error.message}`);
    process.exitCode = 1;
  }
}
