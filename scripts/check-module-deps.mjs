#!/usr/bin/env node
/**
 * Owner map and import-boundary ratchet for docs/core/module-map.json (version 2).
 *
 * K1: every production path in the perimeter has exactly one owner, and a cross-owner import
 * reaches only a named port export or a package export entry. K2: a cross-owner edge follows an
 * allowed owner direction, and no value-import cycle gains an edge. Existing violations are
 * allowances in scripts/module-boundary-baseline.json, keyed by identity; they only shrink.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript6';
import { bindSource } from './lib/source-bindings.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAP_REL = 'docs/core/module-map.json';
const BASELINE_REL = 'scripts/module-boundary-baseline.json';
const BASELINE_KIND = 'openkit-module-boundary-baseline/v1';
const COUNT_KEYS = ['privateImports', 'wrongDirection', 'cycleEdges', 'rustDirection'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', 'coverage', '.turbo']);
const GRAPH = /\.(?:[mc]?[jt]sx?)$/;

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.ok) {
    for (const error of args.errors) console.error(`module deps: ${error}`);
    return 2;
  }
  const result = analyzeModuleDeps(args.root, args.map);
  if (!result.ok) {
    for (const error of result.errors) console.error(`module deps: ${error}`);
    return 1;
  }
  const baselinePath = join(args.root, BASELINE_REL);
  if (args.seed) {
    if (existsSync(baselinePath)) {
      console.error(`module deps: --seed refuses to overwrite ${BASELINE_REL}`);
      return 1;
    }
    writeBaseline(baselinePath, result.keys);
  }
  let baseline;
  try {
    baseline = readBaseline(baselinePath);
  } catch (error) {
    console.error(`module deps: cannot read ${BASELINE_REL}: ${error.message}`);
    return 1;
  }
  const { added, stale } = compareKeys(result.keys, baseline);
  if (args.writeBaseline && stale.length > 0) {
    writeBaseline(baselinePath, shrink(baseline, result.keys));
    stale.length = 0;
  }
  if (args.details) {
    process.stdout.write(`${JSON.stringify({ counts: result.counts, keys: result.keys })}\n`);
  }
  if (added.length > 0 || stale.length > 0) {
    for (const line of added) console.error(`module deps: new violation ${line}`);
    for (const line of stale) {
      console.error(`module deps: stale allowance ${line}; run with --write-baseline to shrink`);
    }
    return 1;
  }
  if (!args.details) process.stdout.write(`${JSON.stringify(result.counts)}\n`);
  return 0;
}

function parseArgs(argv) {
  const args = {
    ok: true,
    errors: [],
    root: REPO_ROOT,
    map: null,
    details: false,
    seed: false,
    writeBaseline: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') args.root = resolve(argv[++index] ?? '');
    else if (arg === '--map') args.map = resolve(argv[++index] ?? '');
    else if (arg === '--details') args.details = true;
    else if (arg === '--seed') args.seed = true;
    else if (arg === '--write-baseline') args.writeBaseline = true;
    else args.errors.push(`unknown option ${arg}`);
  }
  args.map ??= join(args.root, MAP_REL);
  if (args.errors.length > 0) args.ok = false;
  return args;
}

/** Returns hard errors, or the identity keys and their counts. */
export function analyzeModuleDeps(root, mapPath) {
  const assigned = assignOwners(root, mapPath);
  if (!assigned.ok) return assigned;
  const { map, owners } = assigned;
  const errors = [];
  const ports = new Map();
  for (const module of map.modules) {
    for (const port of module.ports) {
      const missing = missingExports(join(root, port.path), port.exports);
      if (missing.length > 0) {
        errors.push(`port ${port.id} names missing exports ${missing.join(', ')}`);
      }
      const names = ports.get(port.path) ?? new Set();
      for (const name of port.exports) names.add(name);
      ports.set(port.path, names);
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const packages = readPackages(root);
  const allowed = new Map();
  const restricted = new Set();
  for (const edge of map.allowedDependencies) {
    for (const [field, owner] of [
      ['targets', edge.to],
      ['importers', edge.from],
    ]) {
      for (const path of edge[field] ?? []) {
        if (owners.get(path) !== owner) {
          errors.push(
            `allowed dependency ${edge.from}->${edge.to} ${field} ${path} is not a ${owner} path`
          );
        }
      }
    }
    if (edge.symbols) {
      for (const target of edge.targets) {
        restricted.add(target);
        const missing = owners.has(target) ? missingExports(join(root, target), edge.symbols) : [];
        if (missing.length > 0) {
          errors.push(`restricted target ${target} does not export ${missing.join(', ')}`);
        }
      }
      for (const importer of edge.importers ?? []) {
        const resolved = resolveSpecifier(
          importer,
          { specifier: edge.specifier, kind: 'value', form: 'import' },
          owners,
          packages
        );
        if (!resolved?.viaPackageExport || !edge.targets.includes(resolved.path)) {
          errors.push(
            `restricted specifier ${edge.specifier} does not resolve through a package export to ${edge.targets.join(', ')}`
          );
        }
        for (const name of escapedNames(
          importer,
          readFileSync(join(root, importer), 'utf8'),
          edge
        )) {
          errors.push(
            `restricted name ${name} escapes ${importer}; only a direct call in that file may use it`
          );
        }
      }
    }
    const key = `${edge.from}->${edge.to}`;
    const rules = allowed.get(key) ?? [];
    rules.push({
      targets: edge.targets ? new Set(edge.targets) : null,
      importers: edge.importers ? new Set(edge.importers) : null,
      symbols: edge.symbols ? new Set(edge.symbols) : null,
      specifier: edge.specifier ?? null,
    });
    allowed.set(key, rules);
  }
  if (errors.length > 0) return { ok: false, errors };
  /** A rule with `symbols` admits only those names, imported (not re-exported) through its exact specifier. */
  const permits = (from, to, target, importer, binding) =>
    from === to ||
    (allowed.get(`${from}->${to}`) ?? []).some(
      (rule) =>
        (rule.targets === null || rule.targets.has(target)) &&
        (rule.importers === null || rule.importers.has(importer)) &&
        (rule.symbols === null ||
          (binding.form === 'import' &&
            binding.specifier === rule.specifier &&
            rule.symbols.has(binding.symbol)))
    );

  if (map.operations) errors.push(...checkOperations(root, map.operations, owners));
  if (errors.length > 0) return { ok: false, errors };
  const keys = { privateImports: {}, wrongDirection: {}, cycleEdges: {}, rustDirection: {} };
  const graph = new Map();
  const dependsOn = new Map();
  for (const importer of owners.keys()) {
    const from = owners.get(importer);
    if (importer.endsWith('.rs')) {
      for (const target of rustReferences(join(root, importer), importer)) {
        if (target === importer || !owners.has(target)) continue;
        if (!permits(from, owners.get(target), target, importer, { symbol: '*' })) {
          keys.rustDirection[`${importer}|${target}`] = 1;
        }
      }
      continue;
    }
    if (!GRAPH.test(importer)) continue;
    for (const binding of importBindings(join(root, importer), importer)) {
      const resolved = resolveSpecifier(importer, binding, owners, packages);
      if (!resolved || resolved.path === importer) continue;
      const target = resolved.path;
      const deps = dependsOn.get(importer) ?? new Set();
      deps.add(target);
      dependsOn.set(importer, deps);
      if (binding.kind === 'value') {
        const next = graph.get(importer) ?? new Set();
        next.add(target);
        graph.set(importer, next);
      }
      if (importer.startsWith('packages/') && target.startsWith('apps/')) {
        errors.push(`package ${importer} imports app file ${target}`);
        continue;
      }
      const to = owners.get(target);
      if (from === to) continue;
      const exported = ports.get(target);
      const isPublic =
        resolved.viaPackageExport ||
        (binding.symbol !== '*' && exported !== undefined && exported.has(binding.symbol));
      if (!isPublic) bump(keys.privateImports, `${importer}|${target}|${binding.symbol}`);
      if (!permits(from, to, target, importer, binding)) {
        keys.wrongDirection[`${importer}|${target}`] = 1;
      }
    }
  }
  for (const target of restricted) {
    for (const dependency of dependsOn.get(target) ?? []) {
      errors.push(`restricted entry ${target} imports ${dependency}; it must stay dependency-free`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  for (const component of stronglyConnected(graph)) {
    const members = new Set(component);
    for (const importer of component) {
      for (const target of graph.get(importer) ?? []) {
        if (members.has(target)) keys.cycleEdges[`${importer}|${target}`] = 1;
      }
    }
  }
  const counts = Object.fromEntries(
    COUNT_KEYS.map((key) => [key, Object.values(keys[key]).reduce((sum, value) => sum + value, 0)])
  );
  return { ok: true, errors: [], counts, keys, owners };
}

/** Reads and validates the map, then assigns each perimeter path to its one owner. */
export function assignOwners(root, mapPath = join(root, MAP_REL)) {
  let map;
  try {
    map = JSON.parse(readFileSync(mapPath, 'utf8'));
  } catch (error) {
    return { ok: false, errors: [`cannot read module map: ${error.message}`] };
  }
  const errors = validateMap(map);
  if (errors.length > 0) return { ok: false, errors };
  for (const path of map.bridgeFiles ?? []) {
    if (!existsSync(join(root, path))) errors.push(`bridge file ${path} does not exist`);
  }
  if (errors.length > 0) return { ok: false, errors };
  const excludes = map.perimeter.exclude.map((source) => new RegExp(source));
  const files = [];
  for (const base of map.perimeter.roots) walk(root, base, files);
  const perimeter = files.filter((file) => !excludes.some((pattern) => pattern.test(file)));
  const selectors = compileSelectors(map.modules);
  for (const module of map.modules) {
    for (const selector of module.pathGlobs) {
      if (/[*?]/.test(selector)) {
        const pattern = compileGlob(selector);
        if (!perimeter.some((file) => pattern.test(file))) {
          errors.push(`module ${module.id} pathGlob ${selector} matches no perimeter path`);
        }
      } else if (!existsSync(join(root, selector))) {
        errors.push(`module ${module.id} pathGlob ${selector} does not exist`);
      }
    }
  }
  const owners = new Map();
  for (const file of perimeter) {
    const found = ownerOf(file, selectors);
    if (found.length === 0) errors.push(`unowned path ${file}`);
    else if (found.length > 1) errors.push(`path ${file} has owners ${found.join(', ')}`);
    else owners.set(file, found[0]);
  }
  for (const module of map.modules) {
    for (const port of module.ports) {
      if (!owners.has(port.path)) {
        errors.push(`port ${port.id} path ${port.path} is not a perimeter path`);
      } else if (owners.get(port.path) !== module.id) {
        errors.push(`port ${port.id} path ${port.path} is owned by ${owners.get(port.path)}`);
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, errors: [], map, owners };
}

function validateMap(map) {
  const errors = [];
  if (!isPlainObject(map) || map.version !== 2) return ['module map must be version 2'];
  rejectUnknownKeys(
    map,
    ['version', 'perimeter', 'modules', 'allowedDependencies', 'bridgeFiles', 'operations'],
    'root',
    errors
  );
  if (
    map.bridgeFiles !== undefined &&
    !(Array.isArray(map.bridgeFiles) && map.bridgeFiles.every(isRepoPath))
  ) {
    errors.push('bridgeFiles must be repository paths');
  }
  const perimeter = map.perimeter;
  if (
    !isPlainObject(perimeter) ||
    !Array.isArray(perimeter.roots) ||
    !perimeter.roots.every(isRepoPath) ||
    !Array.isArray(perimeter.exclude) ||
    !perimeter.exclude.every((value) => typeof value === 'string')
  ) {
    errors.push('perimeter needs roots (repository paths) and exclude (regular expressions)');
  }
  if (!Array.isArray(map.modules) || map.modules.length === 0) {
    errors.push('modules must be a non-empty array');
    return errors;
  }
  const ids = new Set();
  const portIds = new Set();
  for (const module of map.modules) {
    rejectUnknownKeys(module, ['id', 'responsibility', 'pathGlobs', 'ports'], 'module', errors);
    if (typeof module.id !== 'string' || module.id.length === 0 || ids.has(module.id)) {
      errors.push(`module id ${module.id} must be unique and non-empty`);
    }
    ids.add(module.id);
    if (!Array.isArray(module.pathGlobs) || !module.pathGlobs.every(isRepoPath)) {
      errors.push(`module ${module.id} pathGlobs must be repository paths or globs`);
    }
    if (!Array.isArray(module.ports) || module.ports.length === 0) {
      errors.push(`module ${module.id} must name at least one port`);
      continue;
    }
    for (const port of module.ports) {
      rejectUnknownKeys(port, ['id', 'path', 'exports'], `port of ${module.id}`, errors);
      if (!/^P\d{2,3}$/.test(port.id ?? '') || portIds.has(port.id)) {
        errors.push(`port id ${port.id} must be unique Pnn/Pnnn`);
      }
      portIds.add(port.id);
      if (!isRepoPath(port.path) || !Array.isArray(port.exports) || port.exports.length === 0) {
        errors.push(`port ${port.id} needs a path and named exports`);
      }
    }
  }
  if (map.operations !== undefined) {
    const { registry, families, entries } = map.operations ?? {};
    rejectUnknownKeys(
      map.operations ?? {},
      ['registry', 'families', 'entries'],
      'operations',
      errors
    );
    if (
      !isPlainObject(registry) ||
      !isRepoPath(registry.path) ||
      typeof registry.name !== 'string' ||
      typeof registry.acknowledgement !== 'string' ||
      typeof registry.transaction !== 'string' ||
      !Array.isArray(registry.routes) ||
      !registry.routes.every((name) => typeof name === 'string' && name.length > 0) ||
      !Array.isArray(families) ||
      !families.every((family) => typeof family === 'string' && /^[a-z][a-z-]*$/.test(family)) ||
      !isPlainObject(entries)
    ) {
      errors.push(
        'operations needs registry {path, name, acknowledgement, transaction, routes}, families and entries'
      );
    } else {
      rejectUnknownKeys(
        registry,
        ['path', 'name', 'acknowledgement', 'transaction', 'routes'],
        'operations.registry',
        errors
      );
      for (const [key, entry] of Object.entries(entries)) {
        if (
          !isPlainObject(entry) ||
          typeof entry.owner !== 'string' ||
          !Array.isArray(entry.files) ||
          entry.files.length === 0 ||
          (entry.acknowledgement !== undefined && typeof entry.acknowledgement !== 'string')
        ) {
          errors.push(`operation ${key} needs owner and files`);
          continue;
        }
        rejectUnknownKeys(entry, ['owner', 'files', 'acknowledgement'], `operation ${key}`, errors);
        if (!ids.has(entry.owner))
          errors.push(`operation ${key} owner ${entry.owner} is not a module`);
      }
    }
  }
  if (!Array.isArray(map.allowedDependencies)) {
    errors.push('allowedDependencies must be an array');
    return errors;
  }
  for (const edge of map.allowedDependencies) {
    rejectUnknownKeys(
      edge,
      ['from', 'to', 'targets', 'importers', 'symbols', 'specifier'],
      'allowed dependency',
      errors
    );
    if (!ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to) {
      errors.push(`allowed dependency ${edge.from}->${edge.to} must join two known modules`);
    }
    if (
      edge.targets !== undefined &&
      !(Array.isArray(edge.targets) && edge.targets.every(isRepoPath))
    ) {
      errors.push(`allowed dependency ${edge.from}->${edge.to} targets must be paths`);
    }
    if (
      edge.importers !== undefined &&
      !(Array.isArray(edge.importers) && edge.importers.every(isRepoPath))
    ) {
      errors.push(`allowed dependency ${edge.from}->${edge.to} importers must be paths`);
    }
    if (
      edge.symbols !== undefined &&
      !(
        Array.isArray(edge.symbols) &&
        edge.symbols.length > 0 &&
        edge.symbols.every((name) => typeof name === 'string' && name.length > 0) &&
        Array.isArray(edge.targets) &&
        Array.isArray(edge.importers) &&
        typeof edge.specifier === 'string' &&
        edge.specifier.length > 0
      )
    ) {
      errors.push(
        `allowed dependency ${edge.from}->${edge.to} symbols need names, targets, importers and a specifier`
      );
    }
    if (edge.specifier !== undefined && edge.symbols === undefined) {
      errors.push(`allowed dependency ${edge.from}->${edge.to} specifier needs symbols`);
    }
  }
  return errors;
}

/** An exact path beats a glob; among globs the longest static prefix wins. */
function compileSelectors(modules) {
  const exact = new Map();
  const globs = [];
  for (const module of modules) {
    for (const selector of module.pathGlobs) {
      if (/[*?]/.test(selector)) {
        globs.push({
          owner: module.id,
          prefix: staticPrefix(selector).length,
          test: compileGlob(selector),
        });
      } else {
        const owners = exact.get(selector) ?? [];
        owners.push(module.id);
        exact.set(selector, owners);
      }
    }
  }
  return { exact, globs };
}

function ownerOf(file, { exact, globs }) {
  if (exact.has(file)) return [...new Set(exact.get(file))].sort();
  let best = -1;
  let found = new Set();
  for (const glob of globs) {
    if (!glob.test.test(file)) continue;
    if (glob.prefix > best) {
      best = glob.prefix;
      found = new Set([glob.owner]);
    } else if (glob.prefix === best) found.add(glob.owner);
  }
  return [...found].sort();
}

/**
 * Restricted names that leave their permitted importer (M3 K5): the importer may use each name only
 * as the callee of a direct call. A re-export, namespace import, export, assignment, argument or
 * object property makes the value available to other code, so it escapes.
 */
export function escapedNames(path, text, { specifier, symbols }) {
  const { source, checker } = bindSource(path, text, 'restricted importer');
  const escaped = new Set();
  const imports = new Set();
  for (const statement of source.statements) {
    const from =
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : null;
    if (from !== specifier) continue;
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (!clause || !ts.isNamedExports(clause)) for (const name of symbols) escaped.add(name);
      else
        for (const element of clause.elements) {
          const name = (element.propertyName ?? element.name).text;
          if (symbols.includes(name)) escaped.add(name);
        }
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) for (const name of symbols) escaped.add(name);
    for (const element of bindings && ts.isNamedImports(bindings) ? bindings.elements : []) {
      const name = (element.propertyName ?? element.name).text;
      if (symbols.includes(name)) imports.add(element);
    }
  }
  const importedName = (symbol) => {
    const declaration = symbol?.declarations?.find((item) => imports.has(item));
    return declaration && (declaration.propertyName ?? declaration.name).text;
  };
  const visit = (node) => {
    if (ts.isIdentifier(node) && !imports.has(node.parent)) {
      const parent = node.parent;
      const symbol = ts.isShorthandPropertyAssignment(parent)
        ? checker.getShorthandAssignmentValueSymbol(parent)
        : ts.isExportSpecifier(parent)
          ? checker.getExportSpecifierLocalTargetSymbol(parent)
          : checker.getSymbolAtLocation(node);
      const name = importedName(symbol);
      if (name && !(ts.isCallExpression(parent) && parent.expression === node)) escaped.add(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...escaped].sort();
}

function importBindings(absolute, rel) {
  const text = readFileSync(absolute, 'utf8');
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, false);
  const out = [];
  const add = (specifier, symbol, typeOnly, form = 'import') =>
    out.push({ specifier, symbol, kind: typeOnly ? 'type' : 'value', form });
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (!clause) {
        add(specifier, '*', false);
        continue;
      }
      if (clause.name) add(specifier, 'default', clause.isTypeOnly);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) add(specifier, '*', clause.isTypeOnly);
      else if (bindings && bindings.elements.length === 0 && !clause.name) {
        add(specifier, '*', clause.isTypeOnly);
      } else if (bindings) {
        for (const element of bindings.elements) {
          add(
            specifier,
            (element.propertyName ?? element.name).text,
            clause.isTypeOnly || element.isTypeOnly
          );
        }
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const specifier = statement.moduleSpecifier.text;
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause) && clause.elements.length > 0) {
        for (const element of clause.elements) {
          add(
            specifier,
            (element.propertyName ?? element.name).text,
            statement.isTypeOnly || element.isTypeOnly,
            'reexport'
          );
        }
      } else add(specifier, '*', statement.isTypeOnly, 'reexport');
    } else if (
      ts.isImportEqualsDeclaration(statement) &&
      ts.isExternalModuleReference(statement.moduleReference) &&
      ts.isStringLiteral(statement.moduleReference.expression)
    ) {
      add(statement.moduleReference.expression.text, '*', statement.isTypeOnly, 'require');
    }
  }
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      const form = node.expression.kind === ts.SyntaxKind.ImportKeyword ? 'import' : 'require';
      add(node.arguments[0].text, '*', false, form);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      const qualifier = node.qualifier;
      const first = qualifier && (ts.isIdentifier(qualifier) ? qualifier : leftmost(qualifier));
      add(node.argument.literal.text, first ? first.text : '*', true);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/**
 * Operation registry (M3 K6): one deciding owner and declared file families per operation or
 * request subkind, a private registry with one dispatch inside the callback of the acknowledging
 * transaction, and routes and scope guards read from the code agree with the declared entries.
 */
function checkOperations(root, { registry, families, entries }, pathOwners) {
  if (!pathOwners.has(registry.path))
    return [`operation registry ${registry.path} is not a perimeter path`];
  const text = readFileSync(join(root, registry.path), 'utf8');
  const source = ts.createSourceFile(registry.path, text, ts.ScriptTarget.Latest, true);
  const errors = [];
  const handlers = new Map();
  const dispatches = [];
  const exported = (statement) =>
    statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
  const isDeclarationName = (node) =>
    (ts.isVariableDeclaration(node.parent) || ts.isFunctionDeclaration(node.parent)) &&
    node.parent.name === node;
  let declared = false;
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === registry.name &&
      node.initializer
    ) {
      declared = true;
      if (exported(node.parent.parent))
        errors.push(`operation registry ${registry.name} is exported`);
      let value = node.initializer;
      while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) value = value.expression;
      if (ts.isObjectLiteralExpression(value)) {
        for (const property of value.properties) {
          const name =
            property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
              ? property.name.text
              : '<computed>';
          handlers.set(name, property);
        }
      }
    }
    if (ts.isExportSpecifier(node) && (node.propertyName ?? node.name).text === registry.name) {
      errors.push(`operation registry ${registry.name} is exported`);
    }
    if (ts.isIdentifier(node) && node.text === registry.name && !isDeclarationName(node)) {
      if (!ts.isExportSpecifier(node.parent)) dispatches.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!declared || handlers.size === 0) {
    return [`operation registry ${registry.name} not found in ${registry.path}`];
  }
  if (dispatches.length !== 1) {
    errors.push(
      `operation registry ${registry.name} has ${dispatches.length} references besides its declaration; expected 1 dispatch site`
    );
  } else {
    let dispatcher = dispatches[0].parent;
    while (dispatcher && !ts.isFunctionDeclaration(dispatcher)) dispatcher = dispatcher.parent;
    if (!dispatcher?.name || exported(dispatcher)) {
      errors.push(`operation dispatch must sit in a private named function of ${registry.path}`);
    } else {
      const calls = [];
      const find = (node) => {
        if (
          ts.isIdentifier(node) &&
          node.text === dispatcher.name.text &&
          !isDeclarationName(node)
        ) {
          calls.push(node);
        }
        ts.forEachChild(node, find);
      };
      find(source);
      const inside =
        calls.length === 1 && ts.isCallExpression(calls[0].parent)
          ? enclosingFunctionName(calls[0])
          : undefined;
      if (inside !== registry.acknowledgement) {
        errors.push(
          `operation dispatch ${dispatcher.name.text} must have one call, inside ${registry.acknowledgement}; found ${calls.length}${inside ? ` in ${inside}` : ''}`
        );
      } else if (!insideTransaction(calls[0], registry.transaction)) {
        errors.push(
          `operation dispatch ${dispatcher.name.text} must run inside the callback of ${registry.transaction}(...) in ${registry.acknowledgement}`
        );
      }
    }
  }
  const familySet = new Set(families);
  const functions = new Set();
  const collect = (node) => {
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
      functions.add(node.name.getText(source));
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  let sources = null;
  const literalInPerimeter = (value) => {
    sources ??= [...pathOwners.keys()]
      .filter((path) => /\.[cm]?[jt]sx?$/.test(path))
      .map((path) => readFileSync(join(root, path), 'utf8'));
    return sources.some((text) =>
      ["'", '"', '`'].some((quote) => text.includes(`${quote}${value}${quote}`))
    );
  };
  for (const key of handlers.keys()) {
    if (!Object.hasOwn(entries, key)) errors.push(`operation ${key} has no deciding owner`);
  }
  for (const [name, entry] of Object.entries(entries)) {
    const [key, subkind] = name.split('/');
    if (!handlers.has(key)) {
      errors.push(`operation owner entry ${name} has no registry key`);
      continue;
    }
    for (const family of entry.files) {
      if (!familySet.has(family)) {
        errors.push(`operation ${name} file family ${family} is not declared`);
      }
    }
    if (entry.acknowledgement !== undefined && !registry.routes.includes(entry.acknowledgement)) {
      errors.push(
        `operation ${name} acknowledgement ${entry.acknowledgement} is not a declared route of ${registry.path}`
      );
    }
    if (subkind !== undefined && !literalInPerimeter(subkind)) {
      errors.push(`operation ${name} subkind ${subkind} appears in no perimeter source`);
    }
  }
  for (const route of registry.routes) {
    if (!functions.has(route))
      errors.push(`operation route ${route} is not a function in ${registry.path}`);
  }
  const routed = routeTargets(source, registry.routes, new Set(handlers.keys()));
  for (const [name, route] of routed) {
    const declared = entries[name]?.acknowledgement;
    if (declared !== route) {
      errors.push(
        `operation ${name} is acknowledged by ${route} before dispatch; its entry declares ${declared ?? registry.acknowledgement}`
      );
    }
  }
  for (const [name, entry] of Object.entries(entries)) {
    if (entry.acknowledgement !== undefined && routed.get(name) !== entry.acknowledgement) {
      errors.push(
        `operation ${name} declares acknowledgement ${entry.acknowledgement}; no route in ${registry.path} sends it there`
      );
    }
  }
  for (const [key, handler] of handlers) {
    const subkinds = new Set(
      Object.keys(entries)
        .filter((name) => name.startsWith(`${key}/`))
        .map((name) => name.slice(key.length + 1))
    );
    for (const { subkind, allowed, refused } of scopeGuards(handler, subkinds)) {
      const name = subkind === undefined ? key : `${key}/${subkind}`;
      const entry = entries[name] ?? entries[key];
      const denied =
        entry?.files.filter(
          (family) => (allowed !== null && !allowed.has(family)) || refused.has(family)
        ) ?? [];
      if (denied.length > 0) {
        errors.push(
          `operation ${name} declares file families ${entry.files.join(', ')}; its handler refuses ${denied.join(', ')}`
        );
      }
    }
  }
  return errors;
}

/** Name of the nearest enclosing function declaration, method or named function variable. */
function enclosingFunctionName(node) {
  for (let current = node.parent; current; current = current.parent) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name) {
      return current.name.text;
    }
    if (
      (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) &&
      ts.isVariableDeclaration(current.parent) &&
      ts.isIdentifier(current.parent.name)
    ) {
      return current.parent.name.text;
    }
  }
  return undefined;
}

/** True when `node` runs inside a function passed to a `<transaction>(...)` call. */
function insideTransaction(node, transaction) {
  for (let current = node.parent; current; current = current.parent) {
    if (
      (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) &&
      ts.isCallExpression(current.parent) &&
      current.parent.arguments.includes(current)
    ) {
      const callee = current.parent.expression;
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : undefined;
      if (name === transaction) return true;
    }
    if (ts.isFunctionDeclaration(current)) return false;
  }
  return false;
}

const unwrap = (node) => {
  while (node && ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
};
/** Operands of a chain of one logical operator, without parentheses. */
function chain(node, operator) {
  node = unwrap(node);
  return ts.isBinaryExpression(node) && node.operatorToken.kind === operator
    ? [...chain(node.left, operator), ...chain(node.right, operator)]
    : [node];
}
/** `<receiver>.<property> === '<literal>'` (or `!==` with `negated`): returns the literal. */
function comparedLiteral(node, property, negated = false) {
  node = unwrap(node);
  if (
    !ts.isBinaryExpression(node) ||
    node.operatorToken.kind !==
      (negated
        ? ts.SyntaxKind.ExclamationEqualsEqualsToken
        : ts.SyntaxKind.EqualsEqualsEqualsToken) ||
    !ts.isStringLiteralLike(node.right)
  )
    return undefined;
  const left = node.left;
  return ts.isPropertyAccessExpression(left) && property(left) ? node.right.text : undefined;
}
const selectedScope = (left) =>
  left.name.text === 'scope' &&
  ts.isPropertyAccessExpression(left.expression) &&
  left.expression.name.text === 'scopeDb';

/**
 * Operations or subkinds acknowledged by a route function before the default dispatch: a call of
 * the route inside the `then` branches of enclosing `if` statements whose conditions, taken
 * together, test `<x>.operation === '<key>'` and optionally `<y>.kind === '<subkind>'`. Each `||`
 * operand of each condition is one path; the paths of nested conditions combine.
 */
function routeTargets(source, routes, keys) {
  const routed = new Map();
  const literalOf = (terms, property, accept = () => true) =>
    terms
      .map((term) => comparedLiteral(term, (left) => left.name.text === property))
      .find((value) => value !== undefined && accept(value));
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      routes.includes(node.expression.text)
    ) {
      let paths = [{}];
      for (
        let child = node, current = node.parent;
        current;
        child = current, current = current.parent
      ) {
        if (!ts.isIfStatement(current) || current.thenStatement !== child) continue;
        const next = [];
        for (const disjunct of chain(current.expression, ts.SyntaxKind.BarBarToken)) {
          const terms = chain(disjunct, ts.SyntaxKind.AmpersandAmpersandToken);
          const key = literalOf(terms, 'operation', (value) => keys.has(value));
          const subkind = literalOf(terms, 'kind');
          for (const path of paths) {
            if (key !== undefined && path.key !== undefined && path.key !== key) continue;
            if (subkind !== undefined && path.subkind !== undefined && path.subkind !== subkind)
              continue;
            next.push({ key: path.key ?? key, subkind: path.subkind ?? subkind });
          }
        }
        paths = next;
      }
      for (const { key, subkind } of paths) {
        if (key !== undefined)
          routed.set(subkind === undefined ? key : `${key}/${subkind}`, node.expression.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return routed;
}

/**
 * Scope guards that dominate a handler or one of its subkind branches: an `if` statement at the
 * top of the handler body, or of the `then` block of a branch that tests `<x>.kind === '<literal>'`
 * (or any property against a declared subkind), whose branch throws. Each `||` operand of the
 * condition that compares the selected file's scope (`<x>.scopeDb.scope`) narrows the families the
 * branch admits. A guard in any other branch limits only that branch and is not read.
 */
function scopeGuards(handler, subkinds) {
  const guards = [];
  const fn = ts.isPropertyAssignment(handler) ? handler.initializer : handler;
  const throws = (statement) =>
    ts.isThrowStatement(statement) ||
    (ts.isBlock(statement) &&
      statement.statements.length > 0 &&
      ts.isThrowStatement(statement.statements[0]));
  const branchSubkind = (condition) =>
    chain(condition, ts.SyntaxKind.AmpersandAmpersandToken)
      .map(
        (term) =>
          comparedLiteral(term, (left) => left.name.text === 'kind') ??
          [comparedLiteral(term, () => true)].find((value) => subkinds.has(value))
      )
      .find((value) => value !== undefined);
  const admitted = (condition) => {
    let allowed = null;
    const refused = new Set();
    for (const disjunct of chain(condition, ts.SyntaxKind.BarBarToken)) {
      const only = chain(disjunct, ts.SyntaxKind.AmpersandAmpersandToken).map((term) =>
        comparedLiteral(term, selectedScope, true)
      );
      if (only.every((value) => value !== undefined)) {
        allowed = new Set(only.filter((value) => allowed === null || allowed.has(value)));
        continue;
      }
      const value = comparedLiteral(disjunct, selectedScope);
      if (value !== undefined) refused.add(value);
    }
    return allowed === null && refused.size === 0 ? null : { allowed, refused };
  };
  const block = (statements, subkind) => {
    for (const statement of statements) {
      if (ts.isIfStatement(statement) && throws(statement.thenStatement)) {
        const found = admitted(statement.expression);
        if (found) guards.push({ subkind, ...found });
      }
      for (
        let branch = statement;
        branch && ts.isIfStatement(branch);
        branch = branch.elseStatement
      ) {
        const tested = branchSubkind(branch.expression);
        if (tested !== undefined && ts.isBlock(branch.thenStatement)) {
          block(branch.thenStatement.statements, tested);
        }
      }
    }
  };
  if (fn?.body && ts.isBlock(fn.body)) block(fn.body.statements, undefined);
  return guards;
}

/** M2 Rust rule: direct `crate::name` paths and `mod name;` declarations outside test items. */
function rustReferences(absolute, rel) {
  const base = rel.includes('/src/') ? `${rel.split('/src/')[0]}/src/` : null;
  if (base === null) return [];
  const out = new Set();
  let testIndent = null;
  let block = false;
  for (const line of readFileSync(absolute, 'utf8').split('\n')) {
    const tag = line.match(/^(\s*)#\[(?:cfg\(test\)|(?:tokio::)?test(?:\([^\]]*\))?)\]/);
    if (tag) {
      testIndent = tag[1];
      block = false;
      continue;
    }
    if (testIndent !== null) {
      const trimmed = line.trimStart();
      if (!trimmed || trimmed.startsWith('#[') || trimmed.startsWith('//')) continue;
      if (!block && line.includes('{')) block = true;
      if (
        (!block && /;\s*$/.test(line)) ||
        (block &&
          (line === `${testIndent}}` ||
            (/\{.*\}\s*$/.test(line) &&
              line.startsWith(testIndent) &&
              !/^\s{1,}/.test(line.slice(testIndent.length)))))
      ) {
        testIndent = null;
      }
      continue;
    }
    for (const match of line.matchAll(/\bcrate::(\w+)|^\s*(?:pub\s+)?mod\s+(\w+)\s*;/g)) {
      out.add(`${base}${match[1] ?? match[2]}.rs`);
    }
  }
  return [...out];
}

function leftmost(name) {
  let current = name;
  while (ts.isQualifiedName(current)) current = current.left;
  return current;
}

function missingExports(absolute, names) {
  const text = readFileSync(absolute, 'utf8');
  if (absolute.endsWith('.rs')) {
    return names.filter(
      (name) =>
        !new RegExp(
          `\\bpub(?:\\([^)]*\\))?\\s+(?:async\\s+)?(?:fn|trait|struct|enum|type)\\s+${name}\\b`
        ).test(text)
    );
  }
  const source = ts.createSourceFile(absolute, text, ts.ScriptTarget.Latest, false);
  const exported = new Set();
  for (const statement of source.statements) {
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    const isExported = modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) exported.add(element.name.text);
    }
    if (ts.isExportAssignment(statement)) exported.add('default');
    if (!isExported) continue;
    if (modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
      exported.add('default');
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) exported.add(declaration.name.text);
      }
    } else if (statement.name && ts.isIdentifier(statement.name)) exported.add(statement.name.text);
  }
  return names.filter((name) => !exported.has(name));
}

function readPackages(root) {
  const packages = new Map();
  for (const group of ['packages', 'apps']) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      const manifest = join(base, name, 'package.json');
      if (!existsSync(manifest)) continue;
      try {
        const value = JSON.parse(readFileSync(manifest, 'utf8'));
        if (typeof value.name === 'string') {
          packages.set(value.name, { home: `${group}/${name}`, exports: value.exports ?? null });
        }
      } catch {
        // An unreadable manifest leaves its package unresolved; owner errors still apply.
      }
    }
  }
  return packages;
}

function resolveSpecifier(importer, { specifier, kind, form }, owners, packages) {
  let candidate = null;
  let viaPackageExport = false;
  if (specifier.startsWith('.')) {
    candidate = posix.normalize(posix.join(posix.dirname(importer), specifier));
  } else {
    const parts = specifier.split('/');
    const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    const pkg = packages.get(name);
    if (!pkg) return null;
    const subpath = `.${specifier.slice(name.length)}`;
    const conditions = new Set([form, 'node', 'default']);
    if (kind === 'type') conditions.add('types');
    const target = exportTarget(pkg.exports, subpath, conditions);
    if (target) {
      candidate = `${pkg.home}/${target.replace(/^\.\//, '').replace(/^dist\//, 'src/')}`;
      viaPackageExport = true;
    } else if (subpath !== '.') candidate = `${pkg.home}/${subpath.slice(2)}`;
    else return null;
  }
  const options = [
    candidate,
    candidate.replace(/\.js$/, '.ts'),
    candidate.replace(/\.js$/, '.tsx'),
    candidate.replace(/\.mjs$/, '.mts'),
    candidate.replace(/\.cjs$/, '.cts'),
    candidate.replace(/\.d\.ts$/, '.ts'),
    `${candidate}.ts`,
    `${candidate}.tsx`,
    `${candidate}.js`,
    `${candidate}.mjs`,
    `${candidate}.cjs`,
    `${candidate}.json`,
    `${candidate}/index.ts`,
    `${candidate}/index.tsx`,
    `${candidate}/index.js`,
  ];
  const path = options.find((option) => owners.has(option));
  return path ? { path, viaPackageExport } : null;
}

/** Node order: the first key of a conditions object that the import form activates wins. */
function exportTarget(exports, subpath, conditions) {
  if (exports === null || exports === undefined) return null;
  if (typeof exports === 'string') return subpath === '.' ? exports : null;
  const pick = (value) => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = pick(item);
        if (found) return found;
      }
    }
    if (isPlainObject(value)) {
      for (const [key, next] of Object.entries(value)) {
        if (!conditions.has(key)) continue;
        const found = pick(next);
        if (found) return found;
      }
    }
    return null;
  };
  if (!Object.keys(exports).some((key) => key.startsWith('.'))) {
    return subpath === '.' ? pick(exports) : null;
  }
  if (Object.hasOwn(exports, subpath)) return pick(exports[subpath]);
  // Node picks the matching pattern with the longest prefix before `*`, then the longest key.
  let best = null;
  for (const [key, value] of Object.entries(exports)) {
    const star = key.indexOf('*');
    if (star < 0) continue;
    const head = key.slice(0, star);
    const tail = key.slice(star + 1);
    if (!(subpath.startsWith(head) && subpath.endsWith(tail) && subpath.length >= key.length - 1)) {
      continue;
    }
    if (
      best === null ||
      head.length > best.head.length ||
      (head.length === best.head.length && key.length > best.key.length)
    ) {
      best = { key, head, tail, value };
    }
  }
  if (best === null) return null;
  const found = pick(best.value);
  return found
    ? found.replace('*', subpath.slice(best.head.length, subpath.length - best.tail.length))
    : null;
}

/** Iterative Tarjan; returns components with more than one file. */
function stronglyConnected(graph) {
  let counter = 0;
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const components = [];
  for (const start of graph.keys()) {
    if (index.has(start)) continue;
    const work = [[start, [...(graph.get(start) ?? [])], 0]];
    index.set(start, counter);
    low.set(start, counter);
    counter += 1;
    stack.push(start);
    onStack.add(start);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const [node, edges] = frame;
      if (frame[2] < edges.length) {
        const next = edges[frame[2]];
        frame[2] += 1;
        if (!index.has(next)) {
          index.set(next, counter);
          low.set(next, counter);
          counter += 1;
          stack.push(next);
          onStack.add(next);
          work.push([next, [...(graph.get(next) ?? [])], 0]);
        } else if (onStack.has(next)) low.set(node, Math.min(low.get(node), index.get(next)));
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1][0];
        low.set(parent, Math.min(low.get(parent), low.get(node)));
      }
      if (low.get(node) === index.get(node)) {
        const component = [];
        let member;
        do {
          member = stack.pop();
          onStack.delete(member);
          component.push(member);
        } while (member !== node);
        if (component.length > 1) components.push(component);
      }
    }
  }
  return components;
}

function compareKeys(actual, baseline) {
  const added = [];
  const stale = [];
  for (const category of COUNT_KEYS) {
    const now = actual[category];
    const before = baseline[category];
    for (const [key, count] of Object.entries(now)) {
      const allowedCount = before[key] ?? 0;
      if (count > allowedCount) added.push(`${category} ${key} (${count} > ${allowedCount})`);
    }
    for (const [key, count] of Object.entries(before)) {
      if ((now[key] ?? 0) < count) stale.push(`${category} ${key} (${now[key] ?? 0} < ${count})`);
    }
  }
  return { added, stale };
}

function shrink(baseline, actual) {
  const next = {};
  for (const category of COUNT_KEYS) {
    next[category] = {};
    for (const [key, count] of Object.entries(baseline[category])) {
      const kept = Math.min(count, actual[category][key] ?? 0);
      if (kept > 0) next[category][key] = kept;
    }
  }
  return next;
}

/** Stored nested by importer and target to keep the file small and diffable. */
function writeBaseline(path, keys) {
  const out = { schemaVersion: 1, kind: BASELINE_KIND };
  for (const category of COUNT_KEYS) {
    const nested = {};
    for (const key of Object.keys(keys[category]).sort()) {
      const parts = key.split('|');
      const importer = parts[0];
      const rest = parts.slice(1).join('|');
      nested[importer] ??= {};
      nested[importer][rest] = keys[category][key];
    }
    out[category] = nested;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`);
}

function readBaseline(path) {
  const value = JSON.parse(readFileSync(path, 'utf8'));
  if (!isPlainObject(value) || value.schemaVersion !== 1 || value.kind !== BASELINE_KIND) {
    throw new Error(`expected schemaVersion 1 and kind ${BASELINE_KIND}`);
  }
  const flat = {};
  for (const category of COUNT_KEYS) {
    flat[category] = {};
    for (const [importer, rest] of Object.entries(value[category] ?? {})) {
      for (const [tail, count] of Object.entries(rest)) {
        if (!Number.isInteger(count) || count < 1)
          throw new Error(`bad count for ${importer}|${tail}`);
        flat[category][`${importer}|${tail}`] = count;
      }
    }
  }
  return flat;
}

function bump(target, key) {
  target[key] = (target[key] ?? 0) + 1;
}

function walk(root, rel, out) {
  const absolute = join(root, rel);
  if (!existsSync(absolute)) return;
  const stat = statSync(absolute);
  if (stat.isFile()) {
    out.push(rel);
    return;
  }
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (entry.name === '.git' || SKIP_DIRS.has(entry.name)) continue;
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) walk(root, child, out);
    else if (entry.isFile()) out.push(child);
  }
}

function staticPrefix(glob) {
  const star = glob.search(/[*?]/);
  return star < 0 ? glob : glob.slice(0, star);
}

function compileGlob(glob) {
  let source = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === '*' && glob[index + 1] === '*') {
      index += 1;
      if (glob[index + 1] === '/') {
        index += 1;
        source += '(?:.*/)?';
      } else source += '.*';
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

function isRepoPath(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.startsWith('/') &&
    !value.split('/').some((part) => part === '..' || part === '')
  );
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(value, allowed, label, errors) {
  if (!isPlainObject(value)) {
    errors.push(`${label} must be an object`);
    return;
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${label} has unknown key ${key}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
