import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import ts from 'typescript6';

function functionName(node) {
  if (!ts.isFunctionLike(node) || !node.body) return;
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name))
    return node.parent.name.text;
}

function definitionKey(root, node, name) {
  const scope = [name];
  for (let parent = node.parent; parent; parent = parent.parent) {
    const owner = functionName(parent) ?? (ts.isClassDeclaration(parent) && parent.name?.text);
    if (owner) scope.unshift(owner);
  }
  return `${relative(root, node.getSourceFile().fileName)}#${scope.join('.')}`;
}

function fingerprint(node) {
  return createHash('sha256')
    .update(typeof node === 'string' ? node : node.getText())
    .digest('hex');
}

/** Pins reviewed SQL sources and their exact producer functions without a refresh mode. */
export class WorkspaceLifecycleSqlBaseline {
  constructor(root) {
    this.root = root;
    const manifest = JSON.parse(
      readFileSync(new URL('./workspace-lifecycle-sql-baseline.json', import.meta.url), 'utf8')
    );
    this.sites = new Map(Object.entries(manifest.sites));
    this.proofs = new Map(Object.entries(manifest.proofs));
    this.definitions = new Map();
    this.observed = new Map();
  }

  definition(node) {
    if (ts.isImportDeclaration(node)) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const binding of bindings.elements) {
          const key = definitionKey(this.root, node, `import:${binding.name.text}`);
          this.remember(
            key,
            `${node.moduleSpecifier.getText()}\n${binding.getText()}\n${node.importClause.isTypeOnly}`
          );
        }
      }
      return;
    }
    const name =
      functionName(node) ??
      (ts.isVariableDeclaration(node) &&
        ts.isVariableDeclarationList(node.parent) &&
        node.parent.flags & ts.NodeFlags.Const &&
        ts.isIdentifier(node.name) &&
        `const:${node.name.text}`);
    if (!name) return;
    this.remember(definitionKey(this.root, node, name), node);
  }

  remember(key, value) {
    if (!this.sites.has(key) && !this.proofs.has(key)) return;
    this.definitions.set(key, this.definitions.has(key) ? null : fingerprint(value));
  }

  /** Returns the diagnostic for a use outside its unchanged reviewed function and count. */
  visit(node, kind) {
    const owner = ts.findAncestor(node.parent, (ancestor) => Boolean(functionName(ancestor)));
    if (!owner) return 'outside a named function';
    const key = definitionKey(this.root, owner, functionName(owner));
    let counts = this.observed.get(key);
    if (!counts) {
      counts = { opaque: 0, raw: 0 };
      this.observed.set(key, counts);
    }
    const entry = this.sites.get(key);
    counts[kind]++;
    if (counts[kind] > (entry?.[kind] ?? 0) || this.definitions.get(key) !== entry?.hash) {
      return `${key} sha256:${fingerprint(owner)}`;
    }
  }

  /** Refuses stale counts and any change to a function or binding used as proof. */
  failures() {
    const entries = [];
    for (const [key, hash] of this.proofs) {
      if (this.definitions.get(key) !== hash) entries.push(`Workspace SQL proof changed: ${key}`);
    }
    for (const [key, entry] of this.sites) {
      if (this.definitions.get(key) !== entry.hash)
        entries.push(`Workspace SQL baseline function changed: ${key}`);
      const actual = this.observed.get(key);
      if ((actual?.opaque ?? 0) < (entry.opaque ?? 0) || (actual?.raw ?? 0) < (entry.raw ?? 0))
        entries.push(`Workspace SQL baseline count decreased: ${key}`);
    }
    return entries;
  }

  counts() {
    return [...this.observed.values()].reduce(
      (total, { opaque, raw }) => ({ opaque: total.opaque + opaque, raw: total.raw + raw }),
      { opaque: 0, raw: 0 }
    );
  }
}
