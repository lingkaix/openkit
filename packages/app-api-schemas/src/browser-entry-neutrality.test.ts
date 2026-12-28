import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const PACKAGES_ROOT = join(REPO_ROOT, 'packages');
const NODE_BUILTINS = new Set(
  builtinModules.flatMap((name) =>
    name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`]
  )
);

interface WorkspacePackage {
  readonly dir: string;
  readonly exports?: Record<string, string | { readonly default?: string }>;
}

function loadWorkspacePackages(): Map<string, WorkspacePackage> {
  const map = new Map<string, WorkspacePackage>();
  for (const entry of readdirSync(PACKAGES_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgDir = join(PACKAGES_ROOT, entry.name);
    const pkgJson = join(pkgDir, 'package.json');
    if (!existsSync(pkgJson)) continue;
    const meta = JSON.parse(readFileSync(pkgJson, 'utf8')) as {
      name?: string;
      exports?: Record<string, string | { readonly default?: string }>;
    };
    if (meta.name) {
      map.set(meta.name, {
        dir: pkgDir,
        ...(meta.exports ? { exports: meta.exports } : {}),
      });
    }
  }
  return map;
}

/** Maps a compiled `./dist/*.js` export target to its live `./src/*.ts(x)` source file. */
function resolveSourceTarget(pkgDir: string, target: string): string | null {
  const normalized = target.replace(/^\.\//, '');
  if (normalized.startsWith('dist/')) {
    const stem = normalized.slice('dist/'.length).replace(/\.js$/, '');
    for (const ext of ['.ts', '.tsx', '.js', '.mjs']) {
      const candidate = join(pkgDir, 'src', `${stem}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  const direct = resolve(pkgDir, target);
  return existsSync(direct) ? direct : null;
}

/** Resolves a relative import specifier to its TypeScript/JavaScript source file. */
function resolveRelativeSource(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const stem = base.replace(/\.js$/, '');
  for (const candidate of [
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.mts`,
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Strips comments and extracts runtime ESM module specifiers from a source file. */
function runtimeSpecifiers(file: string): string[] {
  const raw = readFileSync(file, 'utf8');
  const uncommented = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const specifiers: string[] = [];
  const staticRe =
    /(?:^|[;\n])\s*(?:import|export)\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const match of uncommented.matchAll(staticRe)) {
    const clause = match[0];
    // Skip `import { type Foo, type Bar } from '...'` where every specifier is type-only (e.g. in .tsx files).
    const braceMatch = /\{([^}]*)\}/.exec(clause);
    if (braceMatch && !clause.includes('*')) {
      const bindings = braceMatch[1]!
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      if (bindings.length > 0 && bindings.every((part) => /^type\s+/.test(part))) continue;
    }
    if (match[1]) specifiers.push(match[1]);
  }
  const dynamicRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of uncommented.matchAll(dynamicRe)) {
    if (match[1]) specifiers.push(match[1]);
  }
  return specifiers;
}

function findReachableNodeBuiltins(
  entryFile: string,
  packages: ReadonlyMap<string, WorkspacePackage>
): string[] {
  const seen = new Set<string>();
  const hits: string[] = [];
  const walk = (file: string, chain: readonly string[]) => {
    if (seen.has(file)) return;
    seen.add(file);
    const nextChain = [...chain, relative(REPO_ROOT, file)];
    for (const spec of runtimeSpecifiers(file)) {
      if (spec.startsWith('node:') || NODE_BUILTINS.has(spec)) {
        hits.push(`${spec} <- ${nextChain.join(' -> ')}`);
        continue;
      }
      if (spec.startsWith('.')) {
        const target = resolveRelativeSource(file, spec);
        if (target) walk(target, nextChain);
        continue;
      }
      const parts = spec.split('/');
      const pkgName = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
      const subpath = spec.startsWith('@')
        ? parts.length > 2
          ? `./${parts.slice(2).join('/')}`
          : '.'
        : parts.length > 1
          ? `./${parts.slice(1).join('/')}`
          : '.';
      const pkg = packages.get(pkgName);
      if (!pkg) continue;
      const exp = pkg.exports?.[subpath];
      const targetPath = typeof exp === 'string' ? exp : exp?.default;
      if (!targetPath) {
        hits.push(`unresolved:${spec} <- ${nextChain.join(' -> ')}`);
        continue;
      }
      const target = resolveSourceTarget(pkg.dir, targetPath);
      if (target) walk(target, nextChain);
    }
  };
  walk(entryFile, []);
  return hits;
}

describe('browser-side package entry neutrality (Q-3)', () => {
  it('reaches no Node-only modules from browser-side workspace package entry points', () => {
    const packages = loadWorkspacePackages();
    const browserEntries = [
      join(PACKAGES_ROOT, 'protocol/src/index.ts'),
      join(PACKAGES_ROOT, 'worker-protocol/src/index.ts'),
      join(PACKAGES_ROOT, 'knowledge-ui/src/index.ts'),
      join(PACKAGES_ROOT, 'app-api-schemas/src/index.ts'),
      join(PACKAGES_ROOT, 'core-client/src/index.ts'),
    ];
    for (const entry of browserEntries) {
      expect(findReachableNodeBuiltins(entry, packages), relative(REPO_ROOT, entry)).toEqual([]);
    }
  });
});
