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

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAP_REL = 'docs/core/module-map.json';
const BASELINE_REL = 'scripts/module-boundary-baseline.json';
const BASELINE_KIND = 'openkit-module-boundary-baseline/v1';
const COUNT_KEYS = ['privateImports', 'wrongDirection', 'cycleEdges'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', 'coverage']);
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
    if (edge.symbols) for (const target of edge.targets) restricted.add(target);
    const key = `${edge.from}->${edge.to}`;
    const rules = allowed.get(key) ?? [];
    rules.push({
      targets: edge.targets ? new Set(edge.targets) : null,
      importers: edge.importers ? new Set(edge.importers) : null,
      symbols: edge.symbols ? new Set(edge.symbols) : null,
    });
    allowed.set(key, rules);
  }
  if (errors.length > 0) return { ok: false, errors };
  /** A rule with `symbols` admits only those names, through a package export entry. */
  const permits = (from, to, target, importer, symbol, viaPackageExport) =>
    from === to ||
    (allowed.get(`${from}->${to}`) ?? []).some(
      (rule) =>
        (rule.targets === null || rule.targets.has(target)) &&
        (rule.importers === null || rule.importers.has(importer)) &&
        (rule.symbols === null || (viaPackageExport && rule.symbols.has(symbol)))
    );

  if (map.operations) errors.push(...checkOperations(root, map.operations, owners));
  if (errors.length > 0) return { ok: false, errors };
  const packages = readPackages(root);
  const keys = { privateImports: {}, wrongDirection: {}, cycleEdges: {} };
  const graph = new Map();
  const dependsOn = new Map();
  for (const importer of owners.keys()) {
    const from = owners.get(importer);
    if (importer.endsWith('.rs')) {
      for (const target of rustReferences(join(root, importer), importer)) {
        if (target === importer || !owners.has(target)) continue;
        if (!permits(from, owners.get(target), target, importer, '*', false)) {
          keys.wrongDirection[`${importer}|${target}`] = 1;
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
      if (!permits(from, to, target, importer, binding.symbol, resolved.viaPackageExport)) {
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
      if (!/^P\d\d$/.test(port.id ?? '') || portIds.has(port.id)) {
        errors.push(`port id ${port.id} must be unique Pnn`);
      }
      portIds.add(port.id);
      if (!isRepoPath(port.path) || !Array.isArray(port.exports) || port.exports.length === 0) {
        errors.push(`port ${port.id} needs a path and named exports`);
      }
    }
  }
  if (map.operations !== undefined) {
    const { registry, owners } = map.operations ?? {};
    if (
      !isPlainObject(registry) ||
      !isRepoPath(registry.path) ||
      typeof registry.name !== 'string' ||
      !isPlainObject(owners)
    ) {
      errors.push('operations needs registry {path, name} and owners');
    } else {
      for (const [key, owner] of Object.entries(owners)) {
        if (!ids.has(owner)) errors.push(`operation ${key} owner ${owner} is not a module`);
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
      ['from', 'to', 'targets', 'importers', 'symbols'],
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
        Array.isArray(edge.targets)
      )
    ) {
      errors.push(`allowed dependency ${edge.from}->${edge.to} symbols need names and targets`);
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
            statement.isTypeOnly || element.isTypeOnly
          );
        }
      } else add(specifier, '*', statement.isTypeOnly);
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
 * Each key of the operation registry has one deciding owner, and the registry has one reference
 * besides its declaration (the dispatch), so every operation commits through one acknowledging
 * transaction.
 */
function checkOperations(root, { registry, owners }, pathOwners) {
  if (!pathOwners.has(registry.path))
    return [`operation registry ${registry.path} is not a perimeter path`];
  const text = readFileSync(join(root, registry.path), 'utf8');
  const source = ts.createSourceFile(registry.path, text, ts.ScriptTarget.Latest, true);
  let keys = null;
  let dispatches = 0;
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === registry.name &&
      node.initializer
    ) {
      let value = node.initializer;
      while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) value = value.expression;
      if (ts.isObjectLiteralExpression(value)) {
        keys = value.properties.map((property) =>
          property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
            ? property.name.text
            : '<computed>'
        );
      }
    }
    if (
      ts.isIdentifier(node) &&
      node.text === registry.name &&
      !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)
    ) {
      dispatches += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (keys === null) return [`operation registry ${registry.name} not found in ${registry.path}`];
  const errors = [];
  for (const key of keys) {
    if (!Object.hasOwn(owners, key)) errors.push(`operation ${key} has no deciding owner`);
  }
  for (const key of Object.keys(owners)) {
    if (!keys.includes(key)) errors.push(`operation owner entry ${key} has no registry key`);
  }
  if (dispatches !== 1) {
    errors.push(
      `operation registry ${registry.name} has ${dispatches} references besides its declaration; expected 1 dispatch site`
    );
  }
  return errors;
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
