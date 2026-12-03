#!/usr/bin/env node
/**
 * Machine projection for docs/core/module-map.json.
 *
 * The graph scans reusable TypeScript modules under apps/nanocore/src. Test entrypoint files
 * are leaves rather than reusable modules, while test-support files remain in the graph as
 * M9 candidates. A file matching more
 * than one module is counted separately; for dependency edges the checker reports only
 * definite cross-module edges whose module sets are disjoint. This makes the edge counts
 * lower bounds while filesInTwoModules preserves the ambiguity explicitly.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_MAP = join(REPO_ROOT, 'docs/core/module-map.json');
const REQUIRED_MODULE_IDS = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M9'];
const COUNT_KEYS = [
  'filesWithoutModule',
  'filesInTwoModules',
  'forbiddenEdges',
  'nonPublicCrossModuleImports',
];

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.ok) {
    for (const error of args.errors) console.error(error);
    return 2;
  }
  const result = analyzeModuleDeps(args.root, args.map);
  if (!result.ok) {
    for (const error of result.errors) console.error(error);
    return 1;
  }
  if (args.details) {
    process.stdout.write(`${JSON.stringify({ counts: result.counts, details: result.details })}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(result.counts)}\n`);
  }
  return 0;
}

function parseArgs(argv) {
  const args = { ok: true, errors: [], root: REPO_ROOT, map: DEFAULT_MAP, details: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') args.root = resolve(argv[++index] ?? '');
    else if (arg === '--map') args.map = resolve(argv[++index] ?? '');
    else if (arg === '--details') args.details = true;
    else args.errors.push(`unknown option ${arg}`);
  }
  if (args.errors.length > 0) args.ok = false;
  return args;
}

export function analyzeModuleDeps(root, mapPath) {
  const errors = [];
  let map;
  try {
    map = JSON.parse(readFileSync(mapPath, 'utf8'));
  } catch (error) {
    return { ok: false, errors: [`cannot read module map: ${error.message}`] };
  }
  validateSchema(map, errors);
  if (errors.length === 0) validateCitations(root, map, errors);
  if (errors.length === 0) validateGlobs(root, map, errors);
  if (errors.length > 0) return { ok: false, errors };

  const sourceAbsolute = join(root, map.sourceRoot);
  if (!existsSync(sourceAbsolute) || !statSync(sourceAbsolute).isDirectory()) {
    return { ok: false, errors: [`sourceRoot does not exist: ${map.sourceRoot}`] };
  }
  const files = collectTypeScriptFiles(root, map.sourceRoot);
  if (files.length === 0) {
    return { ok: false, errors: [`sourceRoot has no files: ${map.sourceRoot}`] };
  }
  const compiled = new Map(
    map.modules.map((module) => [module.id, module.pathGlobs.map((glob) => compileGlob(glob))])
  );
  const assignments = new Map();
  for (const file of files) {
    const matches = [];
    for (const module of map.modules) {
      if (compiled.get(module.id).some((matcher) => matcher.test(file))) matches.push(module.id);
    }
    assignments.set(file, matches);
  }

  const publicFiles = new Map(
    map.modules.map((module) => [
      module.id,
      new Set(module.publicEntryPoints.map((entry) => entry.path)),
    ])
  );
  const allowed = new Set(map.allowedDependencies.map((edge) => `${edge.from}->${edge.to}`));
  const edges = buildImportGraph(root, files);
  const details = {
    filesWithoutModule: [],
    filesInTwoModules: [],
    forbiddenEdges: [],
    nonPublicCrossModuleImports: [],
  };

  for (const [file, modules] of assignments) {
    if (modules.length === 0) details.filesWithoutModule.push(file);
    if (modules.length > 1) details.filesInTwoModules.push({ file, modules });
  }

  for (const edge of edges) {
    const importerModules = assignments.get(edge.importer) ?? [];
    const targetModules = assignments.get(edge.target) ?? [];
    if (importerModules.length === 0 || targetModules.length === 0) continue;
    if (importerModules.some((module) => targetModules.includes(module))) continue;

    const targetIsPublic = targetModules.some((module) =>
      publicFiles.get(module)?.has(edge.target)
    );
    if (!targetIsPublic) details.nonPublicCrossModuleImports.push(edge);

    const hasAllowedPair = importerModules.some((from) =>
      targetModules.some((to) => allowed.has(`${from}->${to}`))
    );
    if (!hasAllowedPair) details.forbiddenEdges.push(edge);
  }

  const counts = Object.fromEntries(COUNT_KEYS.map((key) => [key, details[key].length]));
  return { ok: true, errors: [], counts, details };
}

function validateSchema(map, errors) {
  if (!isPlainObject(map)) {
    errors.push('module map must be a JSON object');
    return;
  }
  rejectUnknownKeys(
    map,
    new Set(['version', 'sourceRoot', 'modules', 'allowedDependencies']),
    'root',
    errors
  );
  if (map.version !== 1) errors.push('version must be 1');
  if (!isRepoRelativePath(map.sourceRoot))
    errors.push('sourceRoot must be a repository-relative path');
  if (!Array.isArray(map.modules)) errors.push('modules must be an array');
  if (!Array.isArray(map.allowedDependencies)) errors.push('allowedDependencies must be an array');
  if (errors.length > 0) return;

  const ids = map.modules.map((module) => module?.id);
  if (new Set(ids).size !== ids.length) errors.push('module ids must be unique');
  for (const id of REQUIRED_MODULE_IDS) {
    if (!ids.includes(id)) errors.push(`missing module ${id}`);
  }
  for (const module of map.modules) validateModule(module, errors);

  const dependencyKeys = new Set();
  for (const [index, edge] of map.allowedDependencies.entries()) {
    const label = `allowedDependencies[${index}]`;
    if (!isPlainObject(edge)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    rejectUnknownKeys(edge, new Set(['from', 'to']), label, errors);
    if (!ids.includes(edge.from)) errors.push(`${label}.from must name a declared module`);
    if (!ids.includes(edge.to)) errors.push(`${label}.to must name a declared module`);
    if (edge.from === edge.to) errors.push(`${label} must not be a self dependency`);
    const key = `${edge.from}->${edge.to}`;
    if (dependencyKeys.has(key)) errors.push(`${label} duplicates ${key}`);
    dependencyKeys.add(key);
  }
}

function validateModule(module, errors) {
  const label = `module ${module?.id ?? '<missing id>'}`;
  if (!isPlainObject(module)) {
    errors.push(`${label} must be an object`);
    return;
  }
  rejectUnknownKeys(
    module,
    new Set(['id', 'name', 'purpose', 'pathGlobs', 'ownedObjects', 'publicEntryPoints']),
    label,
    errors
  );
  if (!/^(?:M[1-9]|N[1-9][0-9]*)$/.test(module.id)) errors.push(`${label}.id is unknown`);
  if (!isNonEmptyString(module.name)) errors.push(`${label}.name must be non-empty`);
  if ('purpose' in module && !isNonEmptyString(module.purpose))
    errors.push(`${label}.purpose must be non-empty when present`);
  if (!Array.isArray(module.pathGlobs) || module.pathGlobs.length === 0) {
    errors.push(`${label}.pathGlobs must be a non-empty array`);
  } else {
    const seen = new Set();
    for (const [index, glob] of module.pathGlobs.entries()) {
      if (!isRepoRelativePath(glob) || glob.includes('\\')) {
        errors.push(`${label}.pathGlobs[${index}] must be a repository-relative POSIX glob`);
      } else if (/[{}[\]]/.test(glob)) {
        errors.push(
          `${label}.pathGlobs[${index}] uses unsupported brace or character-class syntax`
        );
      }
      if (seen.has(glob)) errors.push(`${label}.pathGlobs[${index}] is duplicated`);
      seen.add(glob);
    }
  }
  if (!Array.isArray(module.ownedObjects)) {
    errors.push(`${label}.ownedObjects must be an array`);
  } else {
    const seen = new Set();
    for (const [index, object] of module.ownedObjects.entries()) {
      if (!isNonEmptyString(object))
        errors.push(`${label}.ownedObjects[${index}] must be non-empty`);
      if (seen.has(object)) errors.push(`${label}.ownedObjects[${index}] is duplicated`);
      seen.add(object);
    }
  }
  if (!Array.isArray(module.publicEntryPoints) || module.publicEntryPoints.length === 0) {
    errors.push(`${label}.publicEntryPoints must be a non-empty array`);
    return;
  }
  const entryKeys = new Set();
  for (const [index, entry] of module.publicEntryPoints.entries()) {
    const entryLabel = `${label}.publicEntryPoints[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${entryLabel} must be an object`);
      continue;
    }
    rejectUnknownKeys(entry, new Set(['name', 'kind', 'path', 'line']), entryLabel, errors);
    if (!isNonEmptyString(entry.name)) errors.push(`${entryLabel}.name must be non-empty`);
    if (!['function', 'class'].includes(entry.kind))
      errors.push(`${entryLabel}.kind must be function or class`);
    if (!isRepoRelativePath(entry.path))
      errors.push(`${entryLabel}.path must be a repository-relative path`);
    if (!Number.isSafeInteger(entry.line) || entry.line < 1)
      errors.push(`${entryLabel}.line must be a positive integer`);
    const key = `${entry.name}@${entry.path}`;
    if (entryKeys.has(key)) errors.push(`${entryLabel} duplicates ${key}`);
    entryKeys.add(key);
  }
}

function validateCitations(root, map, errors) {
  for (const module of map.modules) {
    for (const entry of module.publicEntryPoints) {
      const absolute = join(root, entry.path);
      if (!existsSync(absolute) || !statSync(absolute).isFile()) {
        errors.push(`${module.id} ${entry.name}: cited path does not exist: ${entry.path}`);
        continue;
      }
      const lineCount = readFileSync(absolute, 'utf8').split('\n').length;
      if (entry.line > lineCount) {
        errors.push(`${module.id} ${entry.name}: line ${entry.line} is outside ${entry.path}`);
      }
    }
  }
}

function validateGlobs(root, map, errors) {
  for (const module of map.modules) {
    for (const glob of module.pathGlobs) {
      if (!globHasMatch(root, glob)) errors.push(`${module.id}: glob matches no file: ${glob}`);
    }
  }
}

function collectTypeScriptFiles(root, sourceRoot) {
  const absolute = join(root, sourceRoot);
  const files = [];
  walkFiles(absolute, root, files);
  return files
    .filter((file) => file.startsWith(`${sourceRoot}/`) && isTypeScriptGraphFile(file))
    .sort();
}

function buildImportGraph(root, files) {
  const fileSet = new Set(files);
  const edges = new Map();
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const specifier of staticSpecifiers(text)) {
      const target = resolveTypeScriptSpecifier(file, specifier, fileSet);
      if (!target || target === file) continue;
      const key = `${file}\0${target}`;
      if (!edges.has(key)) edges.set(key, { importer: file, target });
    }
  }
  return [...edges.values()].sort((left, right) =>
    `${left.importer}\0${left.target}`.localeCompare(`${right.importer}\0${right.target}`)
  );
}

function staticSpecifiers(text) {
  const tokens = lexTokens(text);
  const specifiers = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== 'name') continue;
    if (token.value === 'import') {
      const next = tokens[index + 1];
      if (!next || next.value === '(' || next.value === '.') continue;
      for (let cursor = index + 1; cursor < Math.min(tokens.length, index + 300); cursor += 1) {
        const item = tokens[cursor];
        if (item.value === ';') break;
        if (item.type === 'string') {
          specifiers.push(item.value);
          break;
        }
      }
      continue;
    }
    if (token.value === 'export') {
      for (let cursor = index + 1; cursor < Math.min(tokens.length, index + 300); cursor += 1) {
        const item = tokens[cursor];
        if (item.value === ';') break;
        if (
          item.type === 'name' &&
          item.value === 'from' &&
          tokens[cursor + 1]?.type === 'string'
        ) {
          specifiers.push(tokens[cursor + 1].value);
          break;
        }
      }
    }
  }
  return specifiers;
}

function lexTokens(text) {
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '/') {
      index = skipLineComment(text, index + 2);
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      index = skipBlockComment(text, index + 2);
      continue;
    }
    if (char === "'" || char === '"') {
      const end = skipQuoted(text, index, char);
      tokens.push({ type: 'string', value: text.slice(index + 1, end - 1) });
      index = end;
      continue;
    }
    if (char === '`') {
      index = skipQuoted(text, index, '`');
      continue;
    }
    if (/[$_A-Za-z]/.test(char)) {
      let end = index + 1;
      while (end < text.length && /[$_0-9A-Za-z]/.test(text[end])) end += 1;
      tokens.push({ type: 'name', value: text.slice(index, end) });
      index = end;
      continue;
    }
    tokens.push({ type: 'punct', value: char });
    index += 1;
  }
  return tokens;
}

function skipLineComment(text, index) {
  const end = text.indexOf('\n', index);
  return end === -1 ? text.length : end;
}

function skipBlockComment(text, index) {
  const end = text.indexOf('*/', index);
  return end === -1 ? text.length : end + 2;
}

function skipQuoted(text, start, quote) {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === '\\') {
      index += 2;
      continue;
    }
    if (text[index] === quote) return index + 1;
    index += 1;
  }
  return text.length;
}

function resolveTypeScriptSpecifier(importer, specifier, fileSet) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  const base = posix.normalize(posix.join(posix.dirname(importer), specifier));
  const candidates = [base];
  if (/\.(?:js|mjs|cjs)$/.test(base)) {
    const withoutJs = base.replace(/\.(?:js|mjs|cjs)$/, '');
    candidates.push(`${withoutJs}.ts`, `${withoutJs}.tsx`);
  } else if (!/\.(?:ts|tsx)$/.test(base)) {
    candidates.push(`${base}.ts`, `${base}.tsx`);
  }
  for (const candidate of [...candidates]) {
    candidates.push(posix.join(candidate, 'index.ts'), posix.join(candidate, 'index.tsx'));
  }
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

function compileGlob(glob) {
  let source = '';
  let index = 0;
  while (index < glob.length) {
    const char = glob[index];
    if (char === '*') {
      if (glob[index + 1] === '*') {
        index += 2;
        if (glob[index] === '/') {
          source += '(?:.*/)?';
          index += 1;
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
        index += 1;
      }
    } else if (char === '?') {
      source += '[^/]';
      index += 1;
    } else {
      source += escapeRegExp(char);
      index += 1;
    }
  }
  return new RegExp(`^${source}$`);
}

function globHasMatch(root, glob) {
  if (!/[*?]/.test(glob)) return existsSync(join(root, glob));
  const prefix = staticGlobPrefix(glob);
  const absolute = join(root, prefix);
  if (!existsSync(absolute)) return false;
  const files = [];
  walkFiles(absolute, root, files);
  const matcher = compileGlob(glob);
  return files.some((file) => matcher.test(file));
}

function staticGlobPrefix(glob) {
  const firstWildcard = glob.search(/[*?]/);
  if (firstWildcard === -1) return glob;
  const beforeWildcard = glob.slice(0, firstWildcard);
  const slash = beforeWildcard.lastIndexOf('/');
  return slash === -1 ? '' : beforeWildcard.slice(0, slash + 1);
}

function walkFiles(absolute, root, files) {
  if (!existsSync(absolute)) return;
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === '.git' ||
      entry.name === 'dist' ||
      entry.name === 'target'
    )
      continue;
    const full = join(absolute, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, root, files);
    } else if (entry.isFile()) {
      files.push(relativePosix(root, full));
    }
  }
}

function relativePosix(root, full) {
  return full.slice(root.length).split(sep).join('/').replace(/^\//, '');
}

function isTypeScriptGraphFile(file) {
  const name = posix.basename(file);
  if (!name.endsWith('.ts') || name.endsWith('.d.ts')) return false;
  return !name.endsWith('.test.ts') && !name.endsWith('.test-d.ts');
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isRepoRelativePath(value) {
  return (
    isNonEmptyString(value) &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.split('/').includes('..') &&
    !value.split('/').includes('')
  );
}

function rejectUnknownKeys(object, allowed, label, errors) {
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) errors.push(`${label}.${key} is not in the schema`);
  }
}

function escapeRegExp(value) {
  return value.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
}

process.exitCode = main();
